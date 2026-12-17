"""異地備份與刪改紀錄。規則見 docs/資料規則.md「備份與測試」。

任何失敗都只記在 status 裡，不往外丟例外：備份出問題不能擋住記工時。
"""
import json
import os
import shutil
from datetime import datetime

DEFAULT_DB = "~/Documents/TimeTracker/TimeTrackerData.json"
# 搬進 TimeTracker/ 資料夾之前的舊位置。只用來擋住「新位置沒資料卻悄悄建空庫」的情況
LEGACY_DB = "~/Documents/TimeTrackerData.json"
ICLOUD_ROOT = "~/Library/Mobile Documents/com~apple~CloudDocs"
MIRROR_NAME = "WorkTime備份"
HISTORY_NAME = "TimeTrackerHistory.jsonl"


class Mirror:
    def __init__(self, db_file, backup_dir, mirror_arg=None):
        self.db_file = db_file
        self.backup_dir = backup_dir
        self.history = os.path.join(os.path.dirname(db_file), HISTORY_NAME)
        self.errors = {}  # 依工作分開記，某一項成功不會蓋掉另一項的失敗
        self.dir = None
        if mirror_arg:
            self.dir = os.path.abspath(os.path.expanduser(mirror_arg))
        elif db_file == os.path.abspath(os.path.expanduser(DEFAULT_DB)):
            # 只有正式資料才寫 iCloud；用 --data 指向其他檔案（測試）時不寫
            root = os.path.expanduser(ICLOUD_ROOT)
            if os.path.isdir(root):
                self.dir = os.path.join(root, MIRROR_NAME)
            else:
                self.errors["icloud"] = "找不到 iCloud Drive，資料沒有異地備份。"

    def status(self):
        return {"enabled": self.dir is not None, "error": "；".join(self.errors.values()) or None}

    def _fail(self, what, e):
        self.errors[what] = f"{what}失敗：{e}"
        print(self.errors[what])

    def startup(self):
        if not self.dir:
            return
        self.copy_old_backups()
        self.sync_history()
        self.copy_today()

    def copy_today(self):
        """把資料檔複製成當天的副本。同一天內每次寫入後覆蓋，所以副本是當天最後的狀態。"""
        if not self.dir:
            return
        try:
            with open(self.db_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            # 空資料庫（例如換新電腦第一次啟動）不能蓋掉當天已有的副本
            if not any(data.values()):
                return
            os.makedirs(self.dir, exist_ok=True)
            dest = os.path.join(self.dir, f"TimeTrackerData_{datetime.now():%Y%m%d}.json")
            shutil.copyfile(self.db_file, dest + ".tmp")
            os.replace(dest + ".tmp", dest)
            self.errors.pop("異地備份", None)
        except Exception as e:
            self._fail("異地備份", e)

    def copy_old_backups(self):
        """第一次啟用時，把本機既有的備份搬一份過去。之後不再重複。"""
        dest = os.path.join(self.dir, "舊備份")
        if os.path.exists(dest) or not os.path.isdir(self.backup_dir):
            return
        try:
            shutil.copytree(self.backup_dir, dest + ".tmp", dirs_exist_ok=True)
            os.replace(dest + ".tmp", dest)
        except Exception as e:
            self._fail("搬移舊備份", e)

    def record(self, store, op, before_items):
        """刪除或修改前，把原本的紀錄接到紀錄檔後面。只增不改。"""
        if not before_items:
            return
        at = datetime.now().isoformat(timespec="seconds")
        text = "".join(
            json.dumps({"at": at, "store": store, "op": op, "before": item}, ensure_ascii=False) + "\n"
            for item in before_items
        )
        self._append(self.history, text)
        if self.dir:
            self._append(os.path.join(self.dir, HISTORY_NAME), text)

    def _append(self, path, text):
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "a", encoding="utf-8") as f:
                f.write(text)
        except Exception as e:
            self._fail("寫入刪改紀錄", e)

    def sync_history(self):
        """把異地那份缺少的行補上（例如上次 iCloud 寫入失敗）。只往後接，不覆蓋。"""
        if not os.path.exists(self.history):
            return
        try:
            target = os.path.join(self.dir, HISTORY_NAME)
            have = set()
            if os.path.exists(target):
                with open(target, "r", encoding="utf-8") as f:
                    have = set(f.read().split("\n"))
            with open(self.history, "r", encoding="utf-8") as f:
                missing = [line for line in f.read().split("\n") if line and line not in have]
            if missing:
                self._append(target, "".join(line + "\n" for line in missing))
        except Exception as e:
            self._fail("同步刪改紀錄", e)
