# WorkTime Pro（Time Tracker）

本機自用的工時、專案、任務管理工具。Python `server.py` 提供靜態檔與 `/api/store`，前端是原生 JS，資料在 `~/Documents/TimeTracker/`（正式資料、備份、歷史檔、測試複本都收在這個資料夾，不在專案裡）。

## 改程式前

- 會讀寫資料的改動，先讀 [docs/資料規則.md](docs/資料規則.md)。規則改了，同步改那份文件和 `scripts/check_data.py`
- 任務管理的規劃與設計：[docs/任務管理_資訊架構.md](docs/任務管理_資訊架構.md)、[docs/任務管理_第1期設計.md](docs/任務管理_第1期設計.md)
- 圖示用 `assets/js/components/icons.js` 的線條 SVG，不用 emoji；顏色、間距用 `assets/css/variables.css` 的變數

## 測試

- 不在正式資料上測。複製一份資料檔，另開 port：
  `python3 server.py --data ~/Documents/TimeTracker/test/TimeTrackerData.json --port 5501`
- 注意：雙擊 `WorkTime.command` 會關掉所有 `server.py` 程序，包含測試用的那個

## 開 PR 前

1. 在測試資料上跑 `python3 -I scripts/check_data.py --data ~/Documents/TimeTracker/test/TimeTrackerData.json`，要全部通過
2. 其他頁面（當日計時、專案管理、財務營收、匯出報表）打開看一遍，console 沒有錯誤
3. PR 說明附驗收 checklist 與逐條結果

## 隱私

repo 是公開的。真實的專案名、人名、Trello 對照等個人資料放 `docs/local/`（已 gitignore），不寫進其他文件或 commit message。
