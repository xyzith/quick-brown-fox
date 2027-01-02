# 動作資料（motion）：零件圖加數字

一個動作是一個 JSON 檔和同一個資料夾裡的幾張零件圖。瀏覽器的播放器（`hub/web/src/motion-player.ts`）讀它、用 WebGL 畫出來（繪圖程式來自 `piying`，見 `.claude/rules/web.md`）；播放器不認得任何角色，哪個動作都照同一套規則畫。看板娘的站姿和坐姿用它（`hub/web/assets/fox/motion/`），工單頁面的候選圖、比較圖和成品也可以是它。

什麼時候用：同一張圖或同幾塊零件只是位移、彎曲、轉動、變淡。每格都要重畫的動作，照樣用逐格圖（`檔案:毫秒,檔案:毫秒,…`）。

## 格式

```json
{
  "width": 560,
  "height": 800,
  "pictures": {
    "body.webp": {},
    "arm.webp": { "points": [10, 0, 50, 0, 12, 60, 52, 62], "triangles": [0, 1, 2, 1, 3, 2] }
  },
  "frames": {
    "rest": [{ "picture": "body.webp" }, { "picture": "arm.webp", "to": [210, 300, 250, 300, 212, 360, 252, 362] }],
    "up": [{ "picture": "body.webp" }, { "picture": "arm.webp", "to": [210, 300, 250, 300, 240, 350, 280, 340], "alpha": 0.8 }]
  },
  "keys": [
    { "frame": "rest", "ms": 1500, "tween": 200 },
    { "frame": "up", "ms": 400, "tween": 400, "fps": 12 }
  ],
  "loop": [0, 2]
}
```

長度都是 px，原點在左上角，y 向下；一對一對的數字是 x、y。

- `width`、`height`：畫面大小，1～4096 的整數。
- `pictures`：用到的零件圖。名稱就是檔名（PNG、JPEG、GIF 或 WebP，和 JSON 同一個資料夾，不寫路徑）。`points` 是網格的點在這張圖上的位置，`triangles` 是每三個一組、從 0 起算的點編號。網格不必是方格：手臂就沿著它的兩側放點，成一條彎曲的帶子。兩個一起省略時，網格是圖的四個角（左上、右上、左下、右下）。網格以外的部分不會畫出來。
- `frames`：畫面的名稱 → 圖層，由後往前。圖層的 `to` 是每個點在畫面上的位置，和 `points` 一樣多；省略時每個點留在它在圖上的位置。`alpha` 是不透明度，0～1，省略時是 1。
- `keys`：時間點，照播放順序。`frame` 是哪個畫面，`ms` 是到下一個時間點多久（1～60000 的整數）。節奏寫在每一段自己身上：
  - 停格：不寫 `tween`。停滿 `ms`，直接換成下一個。
  - 補間：`tween` 是這一段最後多少 ms 用來平順地移到下一個時間點，前面的時間停著不動。`tween` 等於 `ms` 就是整段都在動；停 8 秒再動的，寫 `"ms": 8000, "tween": 160`，不會整段慢慢漂。
  - `fps`：補間時一秒最多畫幾張，1～60 的整數。24 是一拍一（on ones）、12 是一拍二、8 是一拍三；不寫就跟著螢幕更新。
  - 補間只發生在兩邊都有的同一張圖（同一張圖出現兩次以上時照順序配對），點的位置和 `alpha` 都平順地變。換成別張圖（換手、紙、閉眼）一律直接切換：舊的留到下一個時間點，新的那時才出現。
- `loop`：`[從, 到]`，第幾個時間點到第幾個（從 0 起算，不含「到」）會一直重複。前面的只在開始時播一次（坐下），後面的只在結束時播一次（站起來）。省略時播一次，停在最後一個時間點。工單頁面不管 `loop`，永遠從頭到尾重複播。

上限：零件圖加 JSON 共 3 MB（`ANIMATION_MAX_BYTES`）、64 張圖、每張 5000 個點、500 個畫面、每個畫面 64 個圖層、1000 個時間點，座標在 -10000～10000。零件圖不會被縮小（座標會對不上），超過就拒絕；太大時先存成 WebP。runner 和 hub 各檢查一次（`shared/src/motion.ts`），拒絕時說原因。

減少動態效果、或瀏覽器不能用 WebGL 時，只畫停留的那一張：有 `loop` 時是它的第一個時間點，沒有時是最後一個。

## 給 owner 看

`ticket blocker` 的 `--image`、`--compare` 和 `ticket artifact` 的 `--image` 直接給 JSON 檔：`--image round-1/wave.json`。零件圖從同一個資料夾讀。頁面用原本大小播，可以暫停、放慢、一次走一個時間點；同一張 blocker 可以混用動作資料、逐格圖和靜態圖。

## 看板娘的動作

`art/characters/brom-fox/motion/export.mjs` 把 `breath/`、`poses/` 的位移函式轉成上面的格式，`art/characters/brom-fox/loops/export.mjs` 把 `loops/` 的轉成同樣的格式，都寫到 `hub/web/assets/fox/motion/`；用法寫在檔頭。角色專屬的算式只在 `art/`，輸出後只剩數字。

| 檔案 | 動作 |
|---|---|
| `idle.json` | 待命：呼吸，伸懶腰打哈欠（`loops/`） |
| `working.json` | 站著打字（`loops/`） |
| `asking.json` | 揮手（`loops/`） |
| `done.json` | 完成的深呼吸播一次，之後站著眨眼 |
| `blocked.json` | 瞪視、嘆氣、扠腰 |
| `working-think.json` | 托下巴思考 |
| `working-papers.json` | 翻看文件 |
| `working-sitl.json`、`working-sitr.json` | 坐在地上打字（面向左、右），含坐下和站起來 |

- 時間表在 `keys`，頁面不另外存一份。`motion/export.mjs` 輸出的畫面名稱只是編號；`blocked-sigh-1` 這類名稱是它裡面時間表用的。
- 尾巴擺動不是直線移動，所以每 110 ms 放一個時間點，中間才補間。
- 眨眼是另外兩個時間點：同樣的畫面多蓋一張閉眼的零件，120 ms。換臉的零件前 1 ms 也放一個時間點，舊的才會跟著頭移到定位。
- `motion/export.mjs` 加 `--pictures DIR` 會另外把每個畫面用和播放器無關的方式畫成圖，用來檢查（不含擺動的尾巴、眨眼和換上的表情）。
- 網格每 16 px 一個點就夠（尾巴 8 px）：頁面大小時和逐格圖的平均差在 0.7/255 以內，8 px 沒有明顯更好。
