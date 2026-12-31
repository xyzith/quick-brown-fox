# 網格變形：Brom Fox 的檔案和數字

做法本身（哪裡可以拉伸、不動的部分要剛好是 0、節奏、取樣、和原圖比對、哪些沒試過）寫在 runner 給每個 Claude session 的 skill `fox-art:animation` 的 Mesh warp、Tail and other soft parts、Blinking 和 A finished picture with moving pieces 幾節（原文在 `runner/prompts/art/skills/animation/SKILL.md`）。動手前先讀；這裡只寫 Brom Fox 的部分。要新的姿勢圖時直接畫一張；側面的走路、跑步等大動作用 `art/sprite-animation.md` 的拆件骨架。

## 深呼吸（`art/characters/brom-fox/breath/`）

- `mesh.js`：圖的哪一塊聽哪個數字，座標都是在 `poses/src/done-bare.webp`（沒有尾巴的完成姿勢）上量的。換圖時要重量。`warp(圖, 位移函式)` 是共用的網格；改 `mesh.js` 後，這裡、`poses/` 和 `loops/` 的動作都要重新輸出比對。
- `keys.js`：每個時間點一行：時間、胸口、手臂、頭、胸寬、頭的傾斜，和蓋在頭上的表情零件。只改呼吸的方式時，改這個檔就好。
- 可以拉伸的地方：領子、手臂下緣到裙腰接縫之間的一小條、手肘以下的外套。臉、手指和裙襬整塊移動或不動；靴子、腿和裙襬和原圖相同。
- 眉毛、笑容和閉眼是 560×800 的透明圖，只有那一塊有畫，跟著頭一起轉。
- 頭有傾斜，臉在放大時稍軟，頁面大小（寬 200 px 以下）看不出來。

## 尾巴（`art/characters/brom-fox/poses/tails.js`）

- 尾巴是自己一張零件圖，墊在身體後面，沿中線彎曲：尾根一小段固定，越往尾尖轉得越多、越晚。身體的圖上沒有尾巴，所以腿和裙子不會被拉到。
- `TAILS` 是每張尾巴的中線（在那張圖上量的）和固定的比例。什麼時候擺、擺幾度在 `motion/export.mjs` 的 `swings`。
- 完成和托下巴的身體、尾巴，是從原本的圖分開的，被遮住的部分另外請人畫過；要改尾巴時改零件，不要拉伸整張圖。

## 和零件一起用（`art/characters/brom-fox/poses/`）

blocked 和工作中的動作（站著打字除外）。

- `moves.js` 的每一個畫面是一張完稿，可以再加三樣東西：網格位移、蓋在上面繞著手腕轉幾度的手、墊在後面的零件（尾巴、飄走的紙）。
- 瞪視和嘆氣是兩張不同的圖；嘆氣的吸氣和吐氣各用網格動幾格，中間直接切換。閉眼也是另外畫的圖，不是用網格做的。

## 待命、站著打字、揮手（`art/characters/brom-fox/loops/`）

- `keys.js` 是全部的數字（時間、幅度、哪一步眨眼），`motions.js` 是順序和圖層，`parts.js` 是每個部位怎麼彎（座標在零件圖上量的）。
- 只呼吸時用 `rib`：只有胸腔動，脖子以上和肋骨以下的位移剛好是 0。`chest`、`head`、`lean`、`tilt` 是身體和頭另外的動作。
- 手臂是一張伸直的零件，沿骨架彎成帶子；揮的手是前臂繞手肘轉。伸懶腰換了三個頭（平常、半閉、打哈欠），換的時候兩張都彎到同一個位置，才不會跳。

## 輸出

`node art/characters/brom-fox/motion/export.mjs` 把 `breath/`、`poses/` 的位移函式一起轉成頁面播放的動作資料（零件圖加數字，`hub/web/assets/fox/motion/`），`node art/characters/brom-fox/loops/export.mjs` 轉 `loops/` 的；格式和每段的節奏見 `art/motion.md`，用法寫在檔頭。時間表也在 `motion/export.mjs`（呼吸的在 `breath/keys.js`，三個迴圈的在 `loops/keys.js`）。試別的數字時用 `--out` 寫到 worktree 外；`--pictures DIR` 把每個畫面另外畫成圖，用來和之前的比對（只有 `motion/export.mjs` 有）。
