# 網格變形：Brom Fox 的檔案和數字

做法本身（哪裡可以拉伸、不動的部分要剛好是 0、節奏、取樣、和原圖比對、哪些沒試過）寫在 runner 給每個 Claude session 的 skill `fox-art:animation` 的 Mesh warp 和 A finished picture with moving pieces 兩節（原文在 `runner/prompts/art/skills/animation/SKILL.md`）。動手前先讀；這裡只寫 Brom Fox 的部分。要新的姿勢圖時直接畫一張；側面的走路、跑步等大動作用 `art/sprite-animation.md` 的拆件骨架。

## 深呼吸（`art/characters/brom-fox/breath/`）

- `mesh.js`：圖的哪一塊聽哪個數字，座標都是在 `done.webp` 上量的。換圖時要重量。`warp(圖, 位移函式)` 是共用的網格；改 `mesh.js` 後，這裡和 `poses/` 的動作都要重新輸出比對。
- `keys.js`：每個時間點一行數字：時間、胸口、手臂、頭、尾巴、胸寬、頭的傾斜。只改呼吸的方式時，改這個檔就好；四個候選只差這個檔。
- `done.webp`：變形的底圖。
- 可以拉伸的地方：領子、手臂下緣到裙腰接縫之間的一小條、手肘以下的外套、尾巴內部。臉、手指和裙襬整塊移動或不動；靴子、腿和裙襬和原圖相同。
- 尾巴緊貼著裙子和大腿。它的轉動在 `BESIDE`（沿裙子和腿的邊緣的界線）前淡出，尾尖以下在 `UNDER` 淡出，不然腿的線條會變糊。
- 定案的版本頭有傾斜，臉在放大時稍軟，頁面大小（寬 200 px 以下）看不出來。

## 和零件一起用（`art/characters/brom-fox/poses/`）

blocked 和工作中的動作。

- `moves.js` 的每一個畫面是一張完稿，可以再加三樣東西：網格位移、蓋在上面繞著手腕轉幾度的手、墊在後面的零件（坐著的尾巴、飄走的紙）。
- 瞪視和嘆氣是兩張不同的圖；嘆氣的吸氣和吐氣各用網格動幾格，中間直接切換。閉眼也是另外畫的圖，不是用網格做的。

## 輸出

`node art/characters/brom-fox/motion/export.mjs` 把上面兩組的位移函式一起轉成頁面播放的動作資料（零件圖加數字，`hub/web/assets/fox/motion/`），格式和每段的節奏見 `art/motion.md`，用法寫在檔頭。時間表也在這個檔（呼吸的在 `breath/keys.js`）。試別的數字時用 `--out` 寫到 worktree 外；`--pictures DIR` 把每個畫面另外畫成圖，用來和之前的比對。
