#!/usr/bin/env python3
"""
資料檢查腳本（只讀，不改任何檔案）

用法：
    python3 -I scripts/check_data.py                       # 檢查正式資料檔
    python3 -I scripts/check_data.py --data 測試資料.json   # 檢查別的資料檔
    python3 -I scripts/check_data.py --baseline 備份.json   # 另外比對筆數有沒有變少

沒指定 --baseline 時，會拿資料檔旁 TimeTrackerBackups/ 裡最新一份備份來比對。
規則來源：docs/資料規則.md。改了規則就要同步改這支腳本。
有錯誤時結束碼為 1，全部通過為 0。
"""
import argparse
import glob
import json
import os
import sys

COLUMNS = {"someday", "later", "month", "week", "doing", "waiting", "done"}
AREAS = {"work", "personal", "home"}
SOURCES = {"manual", "claude", "antigravity", "trello"}
ARCHIVE_STATUSES = {"pending", "archived", "skipped"}
LEGACY_STORES = ["projects", "entries", "settings", "annualGoals", "manualRevenue"]


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def latest_backup(data_path):
    base = os.path.splitext(os.path.basename(data_path))[0]
    folder = os.path.join(os.path.dirname(data_path), "TimeTrackerBackups")
    files = glob.glob(os.path.join(folder, f"{base}_*.json"))
    return max(files, key=os.path.getmtime) if files else None


def check(data, baseline=None):
    errors, notes = [], []
    projects = data.get("projects", [])
    project_ids = {p.get("id") for p in projects}

    # 1. 每個 store 的 id 不重複
    for store, items in data.items():
        if not isinstance(items, list):
            continue
        ids = [x.get("id") for x in items if isinstance(x, dict) and "id" in x]
        if len(ids) != len(set(ids)):
            errors.append(f"{store}：有重複的 id")

    # 2. 工時、收款掛的專案要存在（收款可以不掛專案）
    for store in ("entries", "manualRevenue"):
        for x in data.get(store, []):
            pid = x.get("projectId")
            if pid is not None and pid not in project_ids:
                errors.append(f"{store} id={x.get('id')}：專案 {pid} 不存在")

    # 3. 任務
    for t in data.get("tasks", []):
        tid = f"tasks id={t.get('id')}"
        if not str(t.get("title", "")).strip():
            errors.append(f"{tid}：標題是空的")
        if t.get("column") not in COLUMNS:
            errors.append(f"{tid}：欄位值 {t.get('column')!r} 不是 7 欄之一")
        if t.get("area") not in AREAS:
            errors.append(f"{tid}：領域值 {t.get('area')!r} 不正確")
        if t.get("source") not in SOURCES:
            errors.append(f"{tid}：來源值 {t.get('source')!r} 不正確")
        if not isinstance(t.get("order"), (int, float)):
            errors.append(f"{tid}：order 不是數字")
        for field in ("createdAt", "columnChangedAt"):
            if not t.get(field):
                errors.append(f"{tid}：缺少 {field}")
        pid = t.get("projectId")
        if pid is not None and pid not in project_ids:
            errors.append(f"{tid}：專案 {pid} 不存在")
        if t.get("column") == "done" and not t.get("doneAt"):
            errors.append(f"{tid}：在完成欄但沒有完成日")
        if t.get("column") != "done" and t.get("doneAt"):
            errors.append(f"{tid}：不在完成欄卻有完成日")

    # 3b. 卡片連結：指向存在的卡、不連自己、雙向
    task_links = {t.get("id"): t.get("links", []) for t in data.get("tasks", [])}
    for t_id, links in task_links.items():
        tid = f"tasks id={t_id}"
        if not isinstance(links, list):
            errors.append(f"{tid}：links 應該是 id 陣列")
            continue
        for other in links:
            if other == t_id:
                errors.append(f"{tid}：連結到自己")
            elif other not in task_links:
                errors.append(f"{tid}：連結的卡片 {other} 不存在")
            elif t_id not in (task_links[other] if isinstance(task_links[other], list) else []):
                errors.append(f"{tid}：連到 {other}，但 {other} 沒有連回來")

    # 3c. 待辦清單：物件陣列，每項有非空白 text 與布林 done
    for t in data.get("tasks", []):
        if "checklist" not in t or t["checklist"] is None:
            continue
        tid = f"tasks id={t.get('id')}"
        cl = t["checklist"]
        if not isinstance(cl, list):
            errors.append(f"{tid}：checklist 應該是陣列")
            continue
        for idx, item in enumerate(cl):
            if not isinstance(item, dict):
                errors.append(f"{tid}：checklist[{idx}] 應該是物件")
                continue
            if not isinstance(item.get("text"), str) or not item["text"].strip():
                errors.append(f"{tid}：checklist[{idx}] 缺少非空白 text")
            if not isinstance(item.get("done"), bool):
                errors.append(f"{tid}：checklist[{idx}] done 應該是布林值")

    # 4. 專案的簡稱、關鍵詞格式
    for p in projects:
        if "aliases" in p and not isinstance(p["aliases"], list):
            errors.append(f"projects id={p.get('id')}：aliases 應該是字串陣列")
        if "archiveStatus" in p:
            if p["archiveStatus"] not in ARCHIVE_STATUSES:
                errors.append(f"projects id={p.get('id')}：archiveStatus 值 {p['archiveStatus']!r} 不正確")
            if p.get("status") != "closed":
                errors.append(f"projects id={p.get('id')}：不是已結案，卻有 archiveStatus")

    # 5. 既有 5 個 store 筆數不能比基準少
    if baseline is not None:
        for store in LEGACY_STORES:
            before, now = len(baseline.get(store, [])), len(data.get(store, []))
            if now < before:
                errors.append(f"{store}：筆數從 {before} 變成 {now}，比基準少")
            else:
                notes.append(f"{store}：{before} → {now}")
    return errors, notes


def main():
    ap = argparse.ArgumentParser(description="WorkTime Pro 資料檢查（只讀）")
    ap.add_argument("--data", default="~/Documents/TimeTracker/TimeTrackerData.json")
    ap.add_argument("--baseline", help="比對筆數用的備份檔；不給就用最新一份自動備份")
    ap.add_argument("--no-baseline", action="store_true", help="不比對筆數")
    args = ap.parse_args()

    data_path = os.path.abspath(os.path.expanduser(args.data))
    data = load(data_path)
    baseline_path = None
    if not args.no_baseline:
        baseline_path = os.path.expanduser(args.baseline) if args.baseline else latest_backup(data_path)
    baseline = load(baseline_path) if baseline_path else None

    errors, notes = check(data, baseline)
    print(f"資料檔：{data_path}")
    print(f"基準檔：{baseline_path or '（不比對筆數）'}")
    print("筆數：" + "、".join(f"{k} {len(v)}" for k, v in data.items() if isinstance(v, list)))
    for n in notes:
        print(f"  {n}")
    if errors:
        print(f"\n✗ 發現 {len(errors)} 個問題：")
        for e in errors:
            print(f"  - {e}")
        sys.exit(1)
    print("\n✓ 全部通過")


if __name__ == "__main__":
    main()
