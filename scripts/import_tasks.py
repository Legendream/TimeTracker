#!/usr/bin/env python3
"""
把匯入檔（例如 Trello 搬家清單）寫進 WorkTime Pro。透過執行中的伺服器 API 寫入，不直接改資料檔。

用法：
    # 先預覽（預設，不寫入）
    python3 -I scripts/import_tasks.py docs/local/trello_import.json
    # 確認後寫入；寫入前會先備份資料檔
    python3 -I scripts/import_tasks.py docs/local/trello_import.json --apply
    # 測試環境
    python3 -I scripts/import_tasks.py 匯入檔.json --port 5501 --data ~/Documents/TimeTracker/test/TimeTrackerData.json --apply

匯入檔格式：
    {
      "projects": [{"id": 1, "shortName": "...", "aliases": ["..."]}],
      "tasks": [{"title": "...", "area": "work", "projectId": 1, "column": "later", "order": 0,
                 "dueDate": "YYYY-MM-DD", "note": "...", "source": "trello", "sourceRef": "https://...",
                 "createdAt": "ISO 時間", ...}]
    }

規則：
- 任務的 sourceRef 已經存在就跳過，重跑不會重複匯入
- 專案的簡稱、關鍵詞只在原本是空的時候填，不覆蓋已經手動改過的值
- 匯入的任務 columnChangedAt 設為匯入當下，所以不會一進來就標「上週」
"""
import argparse
import json
import os
import shutil
import sys
import urllib.request
from datetime import datetime

COLUMNS = {"someday", "later", "month", "week", "doing", "waiting", "done"}
AREAS = {"work", "personal", "home"}
SOURCES = {"manual", "claude", "antigravity", "trello"}


def api(port, method, store, body=None):
    url = f"http://127.0.0.1:{port}/api/store?name={store}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as res:
        return json.loads(res.read().decode("utf-8"))


def backup(data_path):
    folder = os.path.join(os.path.dirname(data_path), "TimeTrackerBackups")
    os.makedirs(folder, exist_ok=True)
    base = os.path.splitext(os.path.basename(data_path))[0]
    dest = os.path.join(folder, f"{base}_import_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json")
    shutil.copy2(data_path, dest)
    return dest


def main():
    ap = argparse.ArgumentParser(description="匯入任務與專案簡稱（預設只預覽）")
    ap.add_argument("file")
    ap.add_argument("--port", type=int, default=5500)
    ap.add_argument("--data", default="~/Documents/TimeTracker/TimeTrackerData.json", help="資料檔路徑，寫入前備份用")
    ap.add_argument("--apply", action="store_true", help="真的寫入")
    args = ap.parse_args()

    with open(args.file, encoding="utf-8") as f:
        payload = json.load(f)
    data_path = os.path.abspath(os.path.expanduser(args.data))

    projects = {p["id"]: p for p in api(args.port, "GET", "projects")}
    existing_tasks = api(args.port, "GET", "tasks")
    existing_refs = {t.get("sourceRef") for t in existing_tasks if t.get("sourceRef")}
    # 匯入的卡排在各欄既有卡片之後，避免 order 撞號
    order_base = {}
    for t in existing_tasks:
        order_base[t.get("column")] = max(order_base.get(t.get("column"), -1), t.get("order", 0))

    # 先檢查匯入檔本身，有錯就整個不寫
    problems = []
    for t in payload.get("tasks", []):
        if not str(t.get("title", "")).strip():
            problems.append(f"任務標題空白：{t}")
        if t.get("column") not in COLUMNS or t.get("area") not in AREAS or t.get("source") not in SOURCES:
            problems.append(f"欄位、領域或來源不正確：{t.get('title')}")
        if t.get("projectId") is not None and t["projectId"] not in projects:
            problems.append(f"專案 {t['projectId']} 不存在：{t.get('title')}")
    for p in payload.get("projects", []):
        if p["id"] not in projects:
            problems.append(f"專案 {p['id']} 不存在（簡稱 {p.get('shortName')}）")
    if problems:
        print("匯入檔有問題，沒有寫入任何資料：")
        for x in problems:
            print("  -", x)
        sys.exit(1)

    project_updates, project_skips = [], []
    for p in payload.get("projects", []):
        cur = projects[p["id"]]
        patch = {}
        if p.get("shortName") and not cur.get("shortName"):
            patch["shortName"] = p["shortName"]
        if p.get("aliases") and not cur.get("aliases"):
            patch["aliases"] = p["aliases"]
        (project_updates if patch else project_skips).append((cur, patch))

    new_tasks = [t for t in payload.get("tasks", []) if t.get("sourceRef") not in existing_refs]
    skipped = len(payload.get("tasks", [])) - len(new_tasks)

    print(f"伺服器 port {args.port}，資料檔 {data_path}")
    print(f"專案：更新 {len(project_updates)} 個，已有值而略過 {len(project_skips)} 個")
    for cur, patch in project_updates:
        print(f"  {cur['id']:>3} {cur['name']} → {patch}")
    print(f"任務：新增 {len(new_tasks)} 張，已匯入過而略過 {skipped} 張")
    for t in new_tasks:
        print(f"  [{t['column']:>7}] {t['title']}  截止 {t.get('dueDate') or '—'}")

    if not args.apply:
        print("\n這是預覽，沒有寫入。確認無誤後加 --apply。")
        return

    print(f"\n已備份：{backup(data_path)}")
    now = datetime.now().astimezone().isoformat()
    for cur, patch in project_updates:
        api(args.port, "PUT", "projects", {**cur, **patch})
    for t in new_tasks:
        task = {k: v for k, v in t.items() if not k.startswith("_")}
        task.setdefault("stage", "")
        task.setdefault("startDate", "")
        task.setdefault("doneAt", "")
        task["columnChangedAt"] = now
        task["order"] = order_base.get(task["column"], -1) + 1 + task.get("order", 0)
        api(args.port, "POST", "tasks", task)
    print("寫入完成。")


if __name__ == "__main__":
    main()
