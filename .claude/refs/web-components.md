# 前端 custom element 列表

`hub/web/src` 裡每個以 `customElements.define` 註冊的 `fox-` element，一個一節。怎麼寫 element 看 `.claude/rules/web.md`「前端規則」；這裡只記有哪些、對外怎麼用。

## 規則

- 做新 element 前先查本列表，能重用（或小幅擴充）現有的就重用，不要另造一個做同樣事的。
- 新增、改名、刪除 element，或改它的對外介面（attribute、property、method、發出的 CustomEvent），在同一個 commit 更新本列表。
- 每節寫 tag、檔案、一行「DOM：shadow／light」（判準見 `.claude/rules/web.md`「前端規則」的 Shadow／light DOM；照原則該用某一種卻沒用時，在這一行一句話寫明為何例外）、一句用途、對外介面。不記「被誰使用」：用 `grep -rn 'fox-xxx' hub/web/src` 查，免得過時。
- `hub/test/web-rules.e2e.ts`（e2e）檢查本列表與 `customElements.define` 一致：漏列或多列都會失敗；也檢查 DOM 標記與程式碼一致（檔案裡有 `attachShadow` ⇔ 標 shadow）。

## 按鈕不做 shadow（FOX-84）

FOX-60 F1 曾把 button 列為候選；FOX-84 決定不做 shadow 的 `<fox-button>`（owner 2026-12-04），F1 關掉。理由：shadow 裡的按鈕不能當 `requestSubmit(submitter)` 的 submitter，隱式送出、`:default`、FormData 帶 submitter 值都要重寫；role、鍵盤、disabled 的無障礙也要自己做；`<fox-form>` 的 `SUBMIT_BUTTONS` 與各處 `querySelectorAll("button")` 找不到它。原生 `<button>` 本來就做得最好，所以技術債改用「樣式集中＋忙碌約定」清：app.css 的按鈕區塊與 7 種變體、`aria-busy` 忙碌與 `busyUntil`，規則在 `.claude/rules/web.md` 的「按鈕（FOX-84）」。

## Shadow 候選

FOX-60 依 `.claude/rules/web.md`「前端規則」的 Shadow／light 判準盤點 `hub/web/src` 重複出現的 UI 片段後，該做成通用 shadow 元件但還沒做的。每條對應 FOX-60 的一條 followup（詳細在那裡）；做成元件的工單在同一個 commit 刪掉該條、並在「列表」加該元件。卡片、分頁、列表列這類畫面組合與綁 hub 資料的小元件照判準用 light，不列在這裡。

### 表單欄位（label＋input／select／textarea）

- 出現位置：app.css 的全域 `input`、`textarea`、`select`、`label`；新對話、＋ 新工單、草稿編輯、工單詳細頁的各欄、配對、runner 上限、篩選、對話輸入框。
- 理由：版型與樣式到處重複且不帶領域知識；但 shadow 裡的控制項要 formAssociated、IME 與保留輸入中文字都要自己處理，轉之前先評估，可能只統一樣式而保持 light。
- 現況：FOX-61 起送出型表單的有標籤控制項都包在 light 的 `<fox-field>`（`field.ts`）裡、表單是 `<fox-form>`；要做這條時從 `<fox-field>` 出發，不另做一個包標籤的元件。
- followup：FOX-60 F5

## 列表

### `fox-activity`

- 檔案：`hub/web/src/activity.ts`
- DOM：light
- 用途：對話狀態列裡 claude 正在做什麼與已經多久（「正在跑 Bash · 12 秒」，FOX-9），每秒自己跳；滿 1 分鐘沒有新輸出時多說「no output for …」（FOX-219）。
- 介面：method `show(a: SessionActivity | undefined, listAt: number, lastSeq: number | undefined)`（`listAt` = 收到 list 時的 `performance.now()`，`lastSeq` = 對話裡最新一行的 seq，連不到 runner 時是 undefined）、`heard(seq, at)`（即時收到一行輸出）。

### `fox-ability-matrix`

- 檔案：`hub/web/src/ability-matrix.ts`
- DOM：light
- 用途：Runner 分頁卡片上方的能力表（FOX-224）：每個 agent 一列、依 runner 分組，欄是 Tickets／Chat／Art／Draw 與 runner 的 Unit tests／E2E tests（同一台的 agent 共用一格）；不適用的格子（非 `DRAW_KINDS` 的 Draw）留空。勾選一改就存；欄名與 agent 名是按鈕，整欄或整列全開，已全開就全關（agent 名不動 runner 的測試能力）。在自己的框裡左右捲動，agent 欄固定；沒有 runner 時不顯示。
- 介面：property `runners: readonly MatrixRunner[]`（`{id, name, caps, agents: {id, kind, caps}[]}`）；event `fox-abilities`（`AbilityChange[]`，`{runner, agent?, name, on}`，沒有 `agent` ＝ runner 的測試能力；以 `request` 發出，`fox-runners` 用 `answer` 交回存檔的 promise）。

### `fox-agent-card`

- 檔案：`hub/web/src/agent-card.ts`
- DOM：light
- 用途：Runner 卡片上的一個 agent（FOX-177，一個 AI 帳號的登入，`section.runner-agent[data-agent]`，放在卡片的 `div.runner-agents`），兩排（FOX-303）：第一排 `kind · id` 與在線時的 `<fox-quota>`，第二排登入狀態（`.agent-login`：方案、帳號 email、refresh token 到期，或「Not logged in」）、「Log in／Log in again」（FOX-105 的網頁登入流程：有工作在跑時先問、`div.login-flow` 的網址與 code、Cancel、`.login-error`，在兩排下面展開）。Grok agent（FOX-175）：登入流程顯示網址與 `strong.login-code`（沒有要貼回的 code），`<fox-quota>` 只有每週用量（7d，FOX-230），額度被拒時另外顯示「Quota used up, retry at …」。能力在 `fox-ability-matrix`，其餘設定在 `fox-agent-details`（FOX-224）。
- 介面：property `view: AgentCardView`（`{agent: AgentView, runner, runnerName, online, commands}`）、`command?: RunnerCommand`（簽章送 `runner.login {agent}`）；event `fox-runner-error`（同 `fox-runner-card`）。

### `fox-agent-details`

- 檔案：`hub/web/src/agent-details.ts`
- DOM：light
- 用途：runner 的 Details 裡一個 agent 的設定（FOX-224，`section.agent-details[data-agent]`）：帳號的停工門檻（FOX-197：「Stop at 5-hour usage (%)」「Stop at 7-day usage (%)」）、帳號的 5 小時總額（FOX-196：`5-hour total: about $40.00 (automatic, from recent use)`，手填的標 `(manual)`；「5-hour total in USD (empty = automatic)」，清空存檔就回到自動；欄位同一排，估計文字在正下方），兩者同帳號的 agent 共用、帳號未知時不顯示；以及 Delete（垃圾桶圖示的 `<fox-confirm>` 兩段式，簽章送 `agent.delete`；被拒的原因進分頁 toast）。Grok 帳號只有每週用量，所以 Grok agent 只顯示 7 天門檻，沒有 5 小時門檻與總額（FOX-230），另有「Account label」（沒有帳號 ID 時同標籤的 agent 共用額度）。自己沒有 Save：放在 `fox-runner-card` 的設定表單裡，由那一顆 Save 一起存（FOX-303）。打到一半的值不被蓋掉。
- 介面：property `view: AgentCardView`、`command?: RunnerCommand`（同 `fox-agent-card`）；唯讀 `settings: AgentSettings | undefined`（改過、要存到 hub 的）、`label: string | undefined`（改過的帳號標籤，runner 的設定）；event `fox-runner-error`（刪除指令的結果）。

### `fox-agent-order`

- 檔案：`hub/web/src/agent-order.ts`
- DOM：light
- 用途：Runner 分頁裡所有 runner 的 agent 的排程順序（FOX-178）：`ol.agent-order` 一列一個 agent（`li[data-runner][data-agent]`），抓握把拖拉或聚焦後按 ↑／↓ 移動。
- 介面：property `agents: readonly AgentOrderRow[]`（依順序）；事件 `fox-agent-order`（detail：新順序 `{runner, agent}[]`），由 `fox-runners` 存到 hub 的 /agent-order。

### `fox-animation`

- 檔案：`hub/web/src/animation.ts`
- DOM：light（通用 widget 的例外：裡面的原生按鈕要用 app.css 的按鈕區塊，同 `fox-confirm`）
- 用途：逐格動畫（FOX-293）：一格一張圖，各停自己的時間，循環播放；所有圖都載入後才開始走（FOX-340）。也播動作資料（FOX-341，`art/motion.md`）：用 `MotionPlayer` 畫在 canvas 上，上一格／下一格是一次一個時間點。平常只有圖（縮圖）；帶 `controls` 時下面多一列 `div.animation-bar`：上一格、Pause／Play、下一格、Slow（每格 4 倍時間），以及「Frame N of M」。
- 介面：property `image: MovingImage`（逐格動畫 `Animation<PagePicture>`，圖是資料或 hub 上的網址；或動作 `MotionImage<PagePicture>`，JSON 和零件圖同樣是資料或網址）、`alt: string`、`controls: boolean`，都在放進頁面前設好。

### `fox-app`

- 檔案：`hub/web/src/app.ts`
- DOM：light
- 用途：整頁外殼：`BrowserConn`、分頁列、狀態列、配對／解除配對切換，依 hash 路由把畫面交給各分頁；未配對頁挑哪台 runner 是 `fox-pair` 的事。
- 介面：無（自己讀 `location.hash` 與 `hashchange`；聽子元素的 `fox-paired`、`fox-joined`、`fox-unread`、`fox-open-session`）。

### `fox-ask-card`

- 檔案：`hub/web/src/ask-card.ts`
- DOM：light
- 用途：claude 的 AskUserQuestion 或權限請求卡片：表單、已回答摘要或已失效。
- 介面：property `item: AskItem`、`live: boolean`；method `sent()`、`failed()`；event `fox-ask-answer`（`AskAnswer`）；沒回答完的題目由內層 `<fox-form>` 發 `fox-form-invalid`（「還沒回答：…」）。

### `fox-attach`

- 檔案：`hub/web/src/attach.ts`
- DOM：light
- 用途：訊息的圖片附件（圖片按鈕與貼上），每次加入都用 `imageProblem` 檢查（FOX-15）；對話框，以及新對話與＋ 新工單的第一則訊息（FOX-95）、草稿編輯器的工單圖片（FOX-97）、美術工單候選圖的回答（FOX-218）。
- 介面：property `images: ImageAttachment[]`、`disabled: boolean`、`per: "message" | "ticket"`（拒收原因說的是一則訊息還是一張工單的上限，預設 message；草稿編輯器用 ticket，FOX-97）；method `add(files: File[])`、`pasteFrom(box: HTMLTextAreaElement)`（貼到 `box` 的圖片加進來）、`settled(): Promise<boolean>`（等還在縮圖的加完；有一張被拒收就是 false，FOX-218）；event `fox-attach-change`（無 detail）、`fox-attach-error`（`string`，拒收原因）。

### `fox-chat`

- 檔案：`hub/web/src/chat.ts`
- DOM：light
- 用途：對話分頁：session 列表、逐字稿、輸入框與 slash 選單、新對話表單、全部關閉流程。
- 介面：property `conn: BrowserConn`、`store: Store`、`repos: readonly Repo[]`；method `show(id?, compose?)`（路由；`compose`＝`#/chat/new`，FOX-139）、`open(id?, fetch?, compose?)`、`refresh()`、`reset()`、`runnerMsg(m: RunnerMsg, from: RunnerId)`；event `fox-waiting`（有沒有 session 在等 owner 回答，`boolean`；沒變也會發）、`fox-unread`（`number`，未讀數）。

### `fox-close-review`

- 檔案：`hub/web/src/close-review.ts`
- DOM：light
- 用途：全部關閉的確認畫面：範圍、會影響哪些 session 與 worktree、關閉結果。
- 介面：property `review: CloseReview`；event `fox-close-confirm`、`fox-close-done`（皆 `CloseScope`）。

### `fox-confirm`

- 檔案：`hub/web/src/confirm.ts`
- DOM：light（通用 widget，照原則該用 shadow；例外：裡面三顆是原生按鈕，外觀要用 app.css 集中的按鈕區塊與變體（FOX-84），shadow root 進不去）
- 用途：兩段式確認按鈕（FOX-91，原 FOX-60 F3）：按觸發鈕換成確認與取消兩顆、焦點移到確認；取消、Esc 或焦點離開這兩顆（點別處、Tab 出去）就收回（取消與 Esc 把焦點還給觸發鈕），沒有計時器。按確認發事件，確認鈕依忙碌約定忙到交回的 promise 結束（取消同時停用），之後回到觸發鈕。不帶領域知識。封存、全部封存、Runner 的撤銷、工單的取消工單用它。
- 介面：attribute `label`（觸發文字）、`confirm`（確認文字，可隨時改，例如數量）、`cancel`（取消文字，預設 `Cancel`）、`variant`（確認鈕的變體 class，例如 `danger`）、`small`（三顆都加 `small`）、`icon`（FOX-303：觸發鈕只顯示這個圖示，`label` 變成它的 `aria-label`；確認與取消仍是文字）、`note`（FOX-102：詢問時在兩顆上方另一行顯示的說明，例如取消工單會清掉什麼；沒設就不顯示）；method `reset()`（收回，送出中不理）、`wait(work: Promise<unknown>)`（直接顯示確認鈕忙到 `work` 結束：請求中途重建的同一顆用）；event `fox-confirm`（`null`；以 `request` 發出，聽的一方用 `answer` 交回請求的 promise）。

### `fox-daily`

- 檔案：`hub/web/src/daily.ts`
- DOM：light
- 用途：Tests 分頁（FOX-70、FOX-331）：最上面是 `<fox-test-places>`，接著每日測試的設定（執行的 runner、每天幾點，hub 當地時間；`<fox-form>`）、每個 repo 一行狀態（FOX-171：最近一筆的時間與 All passed／Failed／Did not run；點開看按工單分組的失敗 ACn、沒標籤的失敗測試與所屬 suite，或沒跑成的原因）與每日全量測試紀錄（新到舊：日期時間、repo、runner、commit 前 8 碼、unit／e2e 通過與失敗數、跳過幾項、失敗的測試名稱、可展開的輸出尾段）。失敗或沒跑成的那一行點開有 Make draft，之後改成規劃對話或工單的連結（FOX-245）。
- 介面：property `conn`、`repos`（開規劃 session 用）、`key`（交給 `<fox-weekly>` 簽名用）；method `load()`（讀 `/admin/api/daily` 與 `/admin/api/tickets`（工單標題），也重讀 `<fox-test-places>`；分頁顯示時由 `FoxApp` 呼叫）、`statusChanged()`（runner 狀態變了，只重讀表格）。

### `fox-devices`

- 檔案：`hub/web/src/devices.ts`
- DOM：light
- 用途：Runner 分頁的 Devices 區塊（未配對頁上放在最前面，緊接配對卡）：共用裝置名單（每台一列 `[data-device]`，Remove 先開 dialog 列出它簽過、會失效的 repo 設定、Weekly check 設定與工單）、等待核准的瀏覽器（`[data-join]`，驗證碼與 Approve）、第一份名單或補上這個瀏覽器的合併 dialog（列出每台 runner 的裝置，owner 確認後才簽），以及不在名單上時的 `fox-join`。名單的驗證與簽章在 `shared-devices.ts`（`SharedDevices`）。
- 介面：property `conn: BrowserConn`；method `statusChanged()`、`refresh()`、`newest(): Promise<DeviceList | undefined>`（配對新 runner 時一起簽出去的名單）；event `fox-joined`（這個瀏覽器剛被核准；`fox-app` 轉成已配對）、`fox-runner-error`。

### `fox-diff`

- 檔案：`hub/web/src/diff-view.ts`
- DOM：light
- 用途：Edit／Write 工具呼叫的 diff（路徑、未套用、行號、語法著色、超過 80 行折疊；FOX-11）。
- 介面：property `diff: ToolDiff`（再設一次就原地重畫，保留展開與焦點）。

### `fox-field`

- 檔案：`hub/web/src/field.ts`
- DOM：light
- 用途：表單欄位（FOX-61）：一個 `label` 包住標籤文字與裡面的原生或自訂控制項，排版沿用 app.css 的 `label`。
- 介面：attribute `label`（標籤文字）、`required`（加到控制項上）。控制項自己的 `data-missing` 取代必填沒填時的「<label>必填」。

### `fox-followup`

- 檔案：`hub/web/src/followup.ts`
- DOM：light
- 用途：一個 followup（FOX-362）：標題、分級、狀態、平常使用會怎樣、記錄原文、再次遇到的情況、處理理由、遇到它的工單連結，以及 Make draft、Mark fixed、Acceptable、Severe／Later、Reopen 按鈕。工單詳細頁與 `<fox-followups>` 共用。
- 介面：property `across: boolean`（在跨工單清單裡：顯示完整編號、原文收合；要在 `view` 之前設）、`keywords?: KeywordStore`（標關鍵字，FOX-429，也在 `view` 之前設）、`view: FollowupView`；event `fox-followup-action`（`FollowupActionDetail`：記錄它的工單編號和動作 `draft`／`set`，以 `request` 發出）。

### `fox-followups`

- 檔案：`hub/web/src/followups.ts`
- DOM：light
- 用途：Follow-ups 清單（`#/tickets/followups`，FOX-362）：所有工單的 followup 依 repo 分組，預設只列值得注意的，可篩選與搜尋；每個 repo 顯示未分級數與 Triage。
- 介面：property `views: readonly FollowupView[] | undefined`（沒給 = 還在讀）、`repos: readonly Repo[]`、`keywords?: KeywordStore`（在 `views` 之前設）；event `fox-triage`（repo 名稱，以 `request` 發出）、`fox-ticket-back`（`null`）。

### `fox-form`

- 檔案：`hub/web/src/form.ts`
- DOM：light
- 用途：所有送出型表單（FOX-61）：包原生 `<form novalidate>`；送出按鈕或 Ctrl/⌘+Enter 送出；送出前用 Constraint Validation 檢查，不合格的欄位紅框（`aria-invalid`）、焦點移到第一個、發事件給 toast；送出中按鈕停用，送出的那顆標忙碌（`aria-busy`，FOX-84）。
- 介面：property `submit: (data: FormData) => unknown`（回傳 promise 就忙到它結束）、property `settled?: () => void`（送出結束、按鈕恢復後呼叫，讓擁有者重新決定送出鈕能不能按，FOX-303）、唯讀 `form`（內層原生 form，之後的子節點改這裡）；event `fox-form-invalid`（`string`，第一個問題）、`fox-form-valid`（無 detail：標紅的欄位都改好，或表單離開頁面；`ToastFeed` 就拿掉它的問題）。

### `fox-join`

- 檔案：`hub/web/src/join.ts`
- DOM：light
- 用途：這個瀏覽器請求加入共用裝置名單：裝置名稱、「Request to join」，送出後顯示要和已配對瀏覽器比對的 16 碼驗證碼與「The codes match」（按了才會用核准後的名單）。
- 介面：property `ask?: (name: string) => Promise<unknown>`、`confirm?: () => Promise<unknown>`、`asking: { code?: string; confirmed?: boolean } | undefined`（請求中；還沒有共用名單時沒有 code）。

### `fox-listbox`

- 檔案：`hub/web/src/listbox.ts`
- DOM：light（通用 widget，照原則該用 shadow；例外：焦點留在宿主的輸入框，輸入框用 `aria-activedescendant` 指 active 選項，id 只在同一個 tree scope 裡有效、不能從外面指進 shadow root，所以選項要跟輸入框放在同一層：頁面裡或宿主的 shadow root 裡）
- 用途：下拉選項清單（FOX-92）：slash 選單與 `fox-multi-select` 的清單共用；選項渲染、active 項（↑↓ 循環、捲到看得見，只捲清單）、單選／多選（多選每列有 ✓）、點選不搶焦點。不帶領域知識，篩選留在宿主。樣式在 `hub/web/assets/listbox.css`，頁面（`app.ts`）與放它的 shadow root 各用 `stylesheet()` 載入；宿主只定位置。
- 介面：property `owner: HTMLElement`（保有焦點的輸入框：設它的 `aria-controls` 與 `aria-activedescendant`）、`multiple: boolean`、`items: ListboxItem[]`（每個選項的內容）、`selected: boolean[]`（多選時哪些勾選）、`active: number`、唯讀 `open`；method `show(active?)`、`hide()`、`key(e: KeyboardEvent): boolean`（宿主把按鍵交給它：開著時 ↑↓、Enter（多選時加 Space），用了就 `preventDefault` 並回 true）；event `fox-listbox-pick`（`number`，選到的選項；Enter／Space 或點選）。

### `fox-login-expired`

- 檔案：`hub/web/src/login-expired.ts`
- DOM：light
- 用途：header 的「登入已過期」橫幅與「重新登入」按鈕（FOX-53）；只有按鈕會整頁重新載入。
- 介面：無（放進去就顯示）。

### `fox-mascot`

- 檔案：`hub/web/src/mascot.ts`
- DOM：light
- 用途：看板娘（FOX-288），兩種主題都可以有，由頁首的 logo 開關、預設隱藏（FOX-318）：蓋在頁面上、不接點擊的一層，畫面上永遠只有一隻。寬螢幕從右下角開始，站著時依狀態換姿勢（工單 blocked > 對話在等回答 > 剛完成 30 秒 > 工作中 > 有工單 In review 或標著 Manual steps，揮手（FOX-326）> 待命）；工作中有五種動作，每種約 1 分鐘，隨機輪流，坐著時要做別的事先花 0.3 秒站起來（FOX-324）；換成剛完成的姿勢時深呼吸一次（約 1.5 秒），之後站著、偶爾眨眼（FOX-330）。所有姿勢都由 `MotionPlayer` 播 `hub/web/assets/fox/motion/` 的動作資料（FOX-341、FOX-330），只有走動用逐格圖；頁面在背景或她隱藏時不畫；減少動態效果或沒有 WebGL 時只畫停留的那一張。手機完全不顯示她；隱藏時是空的，不下載圖也不讀工單。姿勢判斷在 `mascot-pose.ts`，走法在 `mascot-moves.ts`（都是純函式）。
- 移動（FOX-313）：每站 1～3 分鐘自己走到畫面上隨機一處；滑鼠離她的框 100 px 以內就離開，優先往滑鼠的另一邊（跑不下就用走的，都不行才穿過滑鼠），滑鼠來得突然（最近 200 ms 內超過 3 px/ms）而且跑得下時用跑的，否則用走的；停下後滑鼠還在附近就再走。停下的地方整個人在畫面裡，擋到什麼不管。只能停在走路整輪（180 單位）或跑步整輪加剎車走得到的位置；上下最多是左右的一半，太陡時先往旁邊走再走回來。換格時才前進（上下也是），播放順序與距離照 `art/characters/brom-fox/setting.md`。
- 開工（FOX-302）：工單變成 Running 時從她當時的位置往右跑出畫面、再從左邊跑回原位剎車、站定 500 ms（FOX-308）；走動途中開工，停下後才跑；跑一圈的途中又開工不重跑。移動中狀態改變，停下後才換姿勢。
- 位置是 `.mascot` 的 `--right`、`--bottom`（CSS 會夾在畫面內），移動時裡面放 `.mascot-run`，從終點往回算每格的位移。減少動態效果時固定在右下角、身體一半在畫面外，不走不跑，每個狀態只有一張靜止圖。重新載入頁面會回到右下角。
- 影子（FOX-337）：`.mascot-shadow`，她身後地上的一個模糊黑橢圓，中心在腳底的高度，坐著時較高、對準腿貼地的位置（FOX-361），CSS 畫的，圖檔裡沒有。她在畫面上時永遠是同一個元素（換姿勢、開始和結束移動都不重放，過渡才不會斷）：站著一種大小，坐著較寬、左右各有中心（`data-sits`），坐下和站起來的過渡格播多久它就變多久；移動時跟著每格走（`mascot-moves.ts` 的 `shadowOf`），跑步騰空的格子縮小變淡。大小與濃淡在 app.css。
- 介面：method `watch(conn, chat)`：聽 hub 的工單提示與 `<fox-chat>` 的 `fox-waiting`；property `shown`（唯讀）與 method `toggle()`：顯示或隱藏她，存進 localStorage 的 `fox.mascot`；按鈕是 `logoButton()`（`hub/web/src/logo-button.ts`）。

### `fox-multi-select`

- 檔案：`hub/web/src/multi-select.ts`
- DOM：shadow（通用 widget：不帶領域知識，裡面只有另一個通用 shadow 元件 `fox-tag`；範本）
- 用途：多選下拉（FOX-52）：框內以填色、可移除的 `<fox-tag>` 顯示已選（各有移除按鈕（x 圖示，FOX-85），滑鼠或聚焦後 Enter／Space 移除且不展開清單；最多 3 個，其餘「+N」），點開選項清單切換勾選；點外面或 Esc 收合，鍵盤可操作；什麼都不選＝不篩。選項可標 `exclusive`（選它清掉其他，選其他取消它）。
- 介面：property `options: MultiOption[]`（`{value, label, exclusive?}`）、`value: string[]`（設定不發事件、不收合）、`label: string`（框的 aria-label）、`required: boolean`；form-associated（FOX-61）：attribute `name`（選到的值依選項順序放進 FormData）、`required`（沒選就 valueMissing），`validity`、`form` 等同原生控制項；event `fox-multi-change`（`string[]`，依選項順序）。

### `fox-pair`

- 檔案：`hub/web/src/pair.ts`
- DOM：light
- 用途：配對卡：裝置名稱、開始配對、顯示要在該 runner 輸入的碼並等確認；未配對頁的（任一台在線的 runner，多台在線時有「Runner」選單，預設是 owner 順序中第一台在線的，FOX-106），以及 Runner 分頁對任一台 runner 的（FOX-59）。
- 介面：property `pair?: (name: string, signal: AbortSignal) => Promise<PairStart>`（`signal` 在取消時 abort）、`online: boolean`、`runner: RunnerId`、`runnerName: string`（畫面上的名稱）；後三個由 Runner 分頁直接設；method `statusChanged(conn: DeviceConn)`（未配對頁用，`fox-app` 在連線狀態改變與畫出未配對頁時呼叫：卡片自己列出在線的 runner（兩台以上才顯示選單）、挑預設的那台並設好那三個）、`cancel()`（取消進行中的配對，回到空的表單）；event `fox-paired`（`{pub, runner}`）。

### `fox-resource-pick`

- 檔案：`hub/web/src/resource-pick.ts`
- DOM：light
- 用途：art 工單一輪有多個資源時，其中一個資源的回答區塊（FOX-292）：名稱、它的候選圖、要選／要改／都不行／還不回答、選哪張、意見框。放在工單詳細頁的 `<fox-form>` 裡，一個資源一個。
- 介面：property `group: ResourceGroup`、`images: BlockerImage[]`（放進頁面前設好），唯讀 `box`（意見框，給 `attach.pasteFrom`）、`answer: ResourceAnswer | undefined`（undefined = 還沒回答）；method `prepare()`（表單檢查前呼叫：依選的動作設必填與缺少時的說明）。

### `fox-repos`

- 檔案：`hub/web/src/repos-tab.ts`
- DOM：light
- 用途：Repos 分頁（FOX-128，`#/repos`、`#/repos/<name>`）：repo 列表與 Add repo（name、Git URL、path 預設 `work/<name>`），以及單一 repo 的設定頁（path 只顯示、Git URL、Deploy script、Save）；新增與儲存都用這個瀏覽器的裝置金鑰簽 `repo.config`，送 `/admin/api/repos`；儲存時附上欄位填入時的版本，別處已改過就被拒絕，打的字留著。FOX-130 起兩頁都是 `.runner-card` 外觀的卡片：列表每個 repo 一張 `<a href="#/repos/<name>">`（`data-repo`；名字＋ Unsigned、Deploys／No deploy tag，下面分行 path 與 Git URL，長字換行），設定頁分基本資料卡、Deploy script 卡與 Delete 卡（FOX-134，`fox-confirm`；成功後回列表，被拒的原因由 toast 說）。FOX-131：Deploy script 卡有「Write with agent」（選 runner 後開一個寫 script 的對話），agent 的提案在同一張卡顯示說明與 diff（`fox-diff`），「Use proposal」填進輸入框、「Discard」丟掉。FOX-347：同一張卡的「Deploy on」選由哪台 runner 部署（空 = 執行工單的那台），和 script 一起簽。FOX-413：repo 名字下有四個連結（Settings、Documents、Characters、Art），後三頁由 `<fox-gallery>` 顯示；設定的卡片只是藏起來，打到一半的字留著。FOX-331：開了雲端的 基本資料卡上有「Claude cloud」tag，連到 Tests 分頁（開關只在那裡）。
- 介面：property `key?: SigningKey`、`conn?: BrowserConn`；event `fox-open-session`（detail 是 session id）；method `show({repo, section, item})`（路由）、`load()`（每個 `{t:"repos"}` hint 也呼叫）。

### `fox-gallery`

- 檔案：`hub/web/src/gallery.ts`
- DOM：light
- 用途：repo 的文件、角色、美術三頁，以及單一文件、單一角色的頁（FOX-354、FOX-413，唯讀）：文件依 `docs` 的分組列出標題與路徑，打開是 render 後的 markdown（角色檔上方有參考圖）；每個角色一張卡（參考圖、名字），打開只顯示它的參考圖、`art/gallery.json` 裡屬於它的圖和動畫、lore 與 setting 兩份文字；不屬於角色的圖在 Art，照清單順序。網址指的文件或角色不存在時寫出是哪一個，並有回列表的連結。動畫用 `fox-animation`（動作資料直接播，整列的逐格圖先用 `cutSheet` 切格）。內容由 runner 讀（簽名指令 `repo.gallery`、`repo.read`），不經 hub 儲存；檔案一次讀一個，讀不到的在自己的位置寫出路徑和原因。
- 介面：property `toasts?: ToastFeed`（放進頁面前設好）；method `show(conn, repo, section, item?)`（列表重新讀；從列表打開的項目沿用剛讀的）、`close()`（不顯示這幾頁時）。

### `fox-keyword`

- 檔案：`hub/web/src/keyword.ts`
- DOM：light
- 用途：文字裡標出來的一個關鍵字（FOX-429），由 `markKeywords` 產生；滑鼠停留、點一下或 Tab 聚焦時由 `keyword-stack.ts` 開小卡，離開頁面時關掉它的小卡。
- 介面：property `keyword?: Keyword`、`dictionary?: Dictionary`（小卡裡的文字用它再標）。

### `fox-keyword-card`

- 檔案：`hub/web/src/keyword-card.ts`
- DOM：light
- 用途：關鍵字小卡（FOX-429）：名詞、別的叫法、解釋（同樣標出關鍵字）、圖或動畫。位置、層數與關閉由 `keyword-stack.ts` 管。
- 介面：method `show(keyword, dictionary)`。

### `fox-concepts`

- 檔案：`hub/web/src/concepts-tab.ts`
- DOM：light
- 用途：Concepts 分頁（FOX-138，`#/concepts`、`#/concepts/<id>`）：概念列表（標題、更新時間，最近更新的在前；已封存的在下方收合的 Archived (N)，FOX-203）與 New concept 表單（寫下想法，開一個和 AI 的討論，由它記下概念，FOX-215）；單一概念頁用 markdown 顯示內容，有 Edit（記住打開時的 `rev`，存到已被更新的版本會被拒，打的字留著）、Discuss、Archive／Unarchive、Delete（`fox-confirm`）、Open chat，收合的 Earlier versions（每次儲存前的標題與全文，打開才載入，FOX-235），選 repo、可填這次要做什麼（What to do this time）後 Start planning（不封存），目標清單（`fox-concept-goals`）、參考文件（`fox-concept-refs`，FOX-272）與連到它的工單（編號、標題、狀態，FOX-215）。規則見 `.claude/rules/concepts.md`。
- 介面：property `conn: BrowserConn`（開 session；收到 `{t:"concepts"}` hint、或概念頁開著時收到工單 hint 就重新載入）、`repos`；event `fox-open-session`（detail 是 session id）；method `show(id?, followups?)`（路由）、`load()`。

### `fox-reports`

- 檔案：`hub/web/src/reports-tab.ts`
- DOM：light
- 用途：Reports 分頁（FOX-419，`#/reports`、`#/reports/list`、`#/reports/<來源>/<名稱>`）：清單（固定頁在最上面，日報新的在前）、單一份日報或固定頁（markdown；1200px 以上名詞清單放在右欄），捲動時一直在上方的 Ask：打開問題框，送出後帶著整份內容開一個新對話；太長時說明原因並留著問題。規則見 `.claude/rules/reports.md`。
- 介面：property `conn: BrowserConn`（開 session）；event `fox-open-session`（detail 是 session id）；method `show(route)`（路由，每次都重新讀資料夾）、`load()`。

### `fox-concept-goals`

- 檔案：`hub/web/src/concept-goals.ts`
- DOM：light
- 用途：一個概念的目標清單（FOX-215）：勾選／取消、Edit、Delete、Add goal；每次只送一個目標的變更。做完的收在預設收合的 Done (N)（FOX-235）。重新載入時不動正在打的字。
- 介面：property `concept: Concept`、`send: (method, path, body?) => Promise<boolean>`（由 `fox-concepts` 送出並顯示錯誤，成功回 true）。

### `fox-concept-refs`

- 檔案：`hub/web/src/concept-refs.ts`
- DOM：light
- 用途：一個概念的參考文件清單（FOX-272）：每份顯示編號、標題、何時該讀，展開才載入全文（markdown）與 Earlier versions；New ref、Edit（送出打開時的 `rev`）、Delete（`fox-confirm`）。重新載入時不動正在打的字。
- 介面：property `concept: Concept`、`send: (method, path, body?) => Promise<boolean>`、`read: <T>(path) => Promise<T | undefined>`（都由 `fox-concepts` 送出並顯示錯誤）。

### `fox-runner-status`

- 檔案：`hub/web/src/runner-status.ts`
- DOM：light
- 用途：header 狀態列的 runner 部分（FOX-106）：每台沒撤銷的 runner 一段，在線的「<名稱> 2/5」（在跑的工單數／上限，有 pending 時接「(1 pending)」；工單清單載入前寫 online；FOX-367），離線的「<名稱> offline」，後面接一份用量（FOX-230）：agent 順序中第一個在線上且有用量的 agent，標出「<runner> <agent id>」再接它的 `fox-quota`；金鑰與這個頁面 pin 的不同時，警告該台並提供「Trust new key」。手機（760px 以下，FOX-139）把名稱與額度收進一顆開關（每台一個圓點，加那份用量的一個百分比，`button[aria-expanded]`），點一下展開、再點收合；警告照舊直接顯示。
- 介面：property `status: DeviceStatus | undefined`、`trust?: (id: RunnerId) => Promise<void>`；method `setTickets(list)`（每次載入的工單清單，由 `fox-tickets` 的 `onList` 交來）。

### `fox-quota`

- 檔案：`hub/web/src/quota.ts`
- DOM：light
- 用途：一個 agent 的額度視窗，用在 header 與 agent 卡片（「5h 66% (2h10m) · 7d 33% (3d4h)」，用量決定顏色；FOX-43）。
- 介面：property `windows: Record<string, QuotaWindow> | undefined`（undefined＝沒有可顯示的）、`brief: boolean`（只顯示一個百分比：5h，沒有就 7d；手機頁首用，FOX-139、FOX-230；在設 `windows` 前設好）。

### `fox-runner-card`

- 檔案：`hub/web/src/runner-card.ts`
- DOM：light
- 用途：Runner 分頁裡一台 runner（一筆配對紀錄，FOX-106）的卡（FOX-105，`article.runner-card[data-runner]`，可聚焦）。FOX-165 起卡上只有拖拉握把（`.grip`）、名稱、在線、Auto-start 狀態與開關、「Prepare to shut down」（FOX-262，簽章送 `runner.shutdown`；準備中狀態改顯示「preparing to shut down · N busy」，歸零為「safe to shut down」）、落後 hub 版本時多一排更新狀態（FOX-416：「Update waiting · N busy」／「Pausing to update · N busy」／「Update failed: 原因」，與「Pause and update」，簽章送 `runner.update`）、這台的 agent（FOX-177：`div.runner-agents` 裡每個 agent 一個 `<fox-agent-card>`，登入流程在那裡；沒有時「No agents yet」）、「Kind」下拉（claude／grok，FOX-175）與「Add agent」（簽章送 `agent.add {kind}`）與「Details」；卡片上這台自己的部分兩排：名稱、在線、Claude CLI 版本與 Details 一排，Auto-start 狀態與兩顆按鈕一排（FOX-303）。其餘在 Details 開的 modal `<dialog.runner-dialog>`（就地更新，打到一半的字不被蓋掉）：名稱與「Rename」（開出名稱表單，Save／Cancel；重名由 hub 拒絕，原因進分頁 toast）、在線、配對碼、一個設定表單（FOX-303）：同時執行上限（1～5）、同時執行的測試 job 上限（FOX-122，同樣 1～5）、封存對話的保留天數（FOX-108）、處理哪些 repo（FOX-149）、每個 agent 一段 `<fox-agent-details>`（FOX-224；能力在 `fox-ability-matrix`），共用一顆「Save」：沒有改動時停用，一次存所有改過的欄位（hub 的設定一個請求，全存或全不存；`runner.retention` 與 `agent.label` 是簽章指令，有改才送），沒存成的欄位保留打的值，原因進 toast；範圍外紅框並由 `fox-form-invalid` 說明範圍。還有「Pair with this browser」與撤銷。
- 介面：property `record: PairedRunner`（這台的配對紀錄；唯讀 `runner` 是它的 id）、`view: RunnerCardView`（`{online, autoStart?, agents, limit?, testLimit?, repos?, update?, commands}`，`repos`＝每個名單上的 repo 與這台是否處理它（FOX-149），`commands`＝這個瀏覽器能對它下指令）、`command?: RunnerCommand`（簽章送 `runner.autostart`、`runner.shutdown`、`runner.update`、`runner.retention`、`agent.add`、`agent.delete`、`agent.label`、`runner.login` 給這台）、`pairable: boolean`；唯讀 `detailsOpen`（dialog 開著；`fox-runners` 重排時不移動這張）；event `fox-runner-settings`（FOX-303，`{runner, settings: RunnerSettings}`，只帶改過的）、`fox-runner-rename`（`{runner, name}`，聽的一方交回的 promise 成功時為 true，表單就收起）、`fox-runner-revoke`（pub）（這些以 `request` 發出，聽的一方用 `answer` 交回請求的 promise）、`fox-runner-pair`（`RunnerId`）、`fox-runner-error`（`RunnerErrorDetail`（`runner-command.ts`）：`text` 是對 runner 的指令失敗的原因，"" ＝成功；`pair` 是因為沒和這個瀏覽器配對而拒絕的 runner（FOX-344），`fox-runners` 交給 toast，有 `pair` 時附「Pair with this browser」）；method `closeDetails()`。

### `fox-runners`

- 檔案：`hub/web/src/runners.ts`
- DOM：light
- 用途：Runner 分頁（也在未配對頁下方，FOX-105）：最上面是能力表 `fox-ability-matrix`（FOX-224；FOX-331：有 repo 開了雲端時，表前一行寫出是哪些 repo：有上線的 runner 能送雲端時，它們的 e2e 不看這裡的 E2E tests；連到 Tests 分頁看現在在哪裡跑），每台核准的 runner 一張 `fox-runner-card`（FOX-106：任意台數，依 owner 的順序；FOX-165：抓卡片握把拖拉（滑鼠、觸控）或用 Tab 聚焦卡片按 ↑／↓ 改順序（點一下聚焦的卡片不算），存到 hub 的 /order），agent 的排程順序 `fox-agent-order`（FOX-178），以及「Add runner」（`button.add-runner` 開關 `div.add-runner-panel`：新機器上的安裝步驟 `ol.install-steps` 與待核准清單；有 runner 在等時自己打開）：待核准的名稱預填 runner 的提示（`RUNNER_NAME` 或主機名稱，重名時 hub 加後綴），核准不取代任何一台；「與這個瀏覽器配對」在 modal `dialog.pair-dialog` 裡開 `fox-pair`（FOX-59），配對完成自己關；Cancel、Esc 或離開分頁關掉時取消這次配對。
- 介面：property `fetch: Fetch | undefined`（測試用）、`pair?: (name: string, runner: RunnerId, signal?: AbortSignal) => Promise<PairStart>`、`conn: BrowserConn`（runner 狀態與對 runner 的指令）、唯讀 `pending`、`paired`、`devices`（`fox-devices`）；method `load()`、`changed()`（hub 的 `{t:"runners"}` 提示）、`statusChanged()`（runner frame 變了）。

### `fox-session-list`

- 檔案：`hub/web/src/session-list.ts`
- DOM：light
- 用途：對話分頁的 session 列表：篩選、不受篩選影響的 Marked 區段（FOX-283）、進行中／已結束區段、worker 摺疊、全部封存（FOX-16）。
- 介面：property `store: Store`、`repos: readonly Repo[]`；method `update(sessions: SessionInfo[], selected: string | undefined, unread: (s) => Unread)`；event `fox-session-pick`（`string`，session id）、`fox-session-archive-all`（`string[]`；以 `request` 發出，聽的一方用 `answer` 交回請求的 promise，發的按鈕忙碌到它結束（FOX-84））。

### `fox-table`

- 檔案：`hub/web/src/table.ts`
- DOM：light（通用 widget，照原則該用 shadow；例外：表頭與列首是原生按鈕，要用 app.css 的按鈕區塊（`plain` 變體），展開的子列也是呼叫端自己的 `<tr>`，樣式在 app.css）
- 用途：可排序表格（FOX-103）：依欄位定義與資料畫表頭與資料列；點表頭排序、再點反向（文字欄先 A→Z、數字欄靠右先大到小，沒有值排最後），`aria-sort` 與排序中那欄的 ↑／↓ 圖示；頂端不參與排序的摘要列（`tbody.table-summary`）；可展開列（列首按鈕帶 `aria-expanded`，點列或按鈕切換，子列帶 `table-child`），換資料時保留仍存在的展開列。外觀是 app.css 的表格區塊與 `--table-*` 變數（斑馬紋含子列）。
- 介面：property `columns: TableCol<R>[]`（`{key, label, text?, value, cell?, className?}`）、`rows: R[]`、`rowKey: (r) => string | number`、`sort: TableSort`（`{key, dir: 1 | -1}`，預設排序；點表頭會改它）、`tieBreak?: (a, b) => number`（同值的次要排序）、`filter?: (r) => boolean`（只隱藏不顯示的列，它們仍算在資料裡、展開狀態保留）、`summary: TableSummary[]`（`{label, span, cells}`）、`expand?: (r) => HTMLTableRowElement[]`（展開時的子列；沒給就不能展開）。

### `fox-tag`

- 檔案：`hub/web/src/tag.ts`
- DOM：shadow（通用 widget：不帶領域知識，樣式在 `hub/web/assets/tag.css`）
- 用途：小標籤（FOX-60）：工單與 session 狀態、runner、條件的 e2e 狀態、後續事項種類、多選框裡的已選值、工單標題後的「會衝突」（實心）、工單的 repo 簡寫（淡色底，FOX-239）。文字是它自己的內容，沒有文字時不顯示。狀態→顏色的對應留在呼叫端（`ticket-util.ts`、`session-list.ts`）。
- 介面：attribute（或 property）`tone`：`muted`／`run`／`ask`／`fresh`／`good`／`bad`／`kw`（:root 同名變數，kw＝`--syn-kw`；不給＝繼承字色）；property `hue`（度數，FOX-239）改用自己的色相（`--tag-hue` 的亮度與彩度），給數量不定、要各不相同的一組；外觀預設外框（字色＋同色框線），`faint` 框線改 `--line`，`solid` 為實心（FOX-90：底色是 tone 的顏色、字色 `--on-signal`、粗體、無可見框線，給訊號用），`tint` 為淡色底（FOX-239：字色是 tone 的顏色、底色是同色的淡色、無可見框線，給分類用）；`filled` 為填色（已選值的淡底：底色 `--hover`、無框線）；`removable` 尾端加移除按鈕（Lucide 的 x 圖示，FOX-85）（可聚焦，Enter／Space 可按；它的 click 與按鍵照常往外傳，外層以 `composedPath()` 分辨）；event `fox-tag-remove`（`null`，按了移除；tag 不會自己移除）。

### `fox-toast`

- 檔案：`hub/web/src/toast.ts`
- DOM：shadow（通用 widget：不帶領域知識，樣式在 `hub/web/assets/toast.css`）
- 用途：分頁的提示（FOX-86）：一條訊息浮在視窗底部置中，帶關閉鈕（x 圖示，FOX-85；可聚焦，Enter／Space 可按）關掉這一條；沒有訊息時 `hidden`。每個分頁各放一個，由 `ToastFeed`（`toast-feed.ts`）決定顯示哪一條；分頁不在畫面上時跟著不見。
- 介面：property `message: string`（"" ＝隱藏）、`tone: ToastTone`（attribute `tone`，`bad`：錯誤，`good`：成功，FOX-205，`info`：目前狀態，FOX-276）、`action: string`（訊息旁按鈕的文字，"" ＝沒有按鈕，FOX-344）；event `fox-toast-dismiss`（`null`，按了關閉，toast 已自己隱藏）、`fox-toast-action`（`null`，按了那顆按鈕）。

### `fox-test-places`

- 檔案：`hub/web/src/test-places.ts`
- DOM：light
- 用途：Tests 分頁最上面的表（FOX-331）：每個 repo 一列，Claude cloud 開關（一改就存到 `/admin/api/repos/<name>/cloud`）與每日測試、工單 e2e、工單 unit 現在會在哪裡跑和原因；內容由 hub 的 `GET /admin/api/daily/places` 算好，頁面不自己判斷。沒有 repo 時不顯示；在自己的框裡左右捲動。
- 介面：property `conn`（runner 名稱）、`toasts`（分頁的 `ToastFeed`），由 `<fox-daily>` 設定；method `load()`。

### `fox-thumbs`

- 檔案：`hub/web/src/thumbs.ts`
- DOM：light
- 用途：一排圖片縮圖（使用者訊息、工具結果、附件），點開看大圖（FOX-15）。逐格動畫（FOX-293）和動作資料（FOX-341）在縮圖裡就循環播放，大圖多一列控制（`fox-animation`）。
- 介面：property `images: (ChatImage | PagePicture | MovingImage)[]`、`removable: boolean`、`numbered: "Image" | "Comparison"`（每張標上從 1 起的號碼 `.thumb-number`；卡點的候選圖用 Image，FOX-176，只供比較的圖用 Comparison，標籤寫「Comparison N」，FOX-218）、`first: number`（第一張的號碼，預設 1，FOX-292）；event `fox-thumb-remove`（`number`，第幾張）。

### `fox-ticket-detail`

- 檔案：`hub/web/src/ticket-detail.ts`
- DOM：light
- 用途：單張工單的詳細頁，標題列（最前面是優先序圖示 `prioIcon`，與列表相同，FOX-237）與卡點下是一欄 `section.ticket-card.card-<名稱>` 卡片（FOX-110，各有 h3 標題列；順序：Actions（狀態動作、補充指示、開工框、優先序與前提）→ Story → Acceptance criteria → Tests → Decisions → Follow-ups → Manual steps → Session → Log）：規格（含工單圖片的縮圖 `<fox-thumbs>`，點開 lightbox，FOX-97）、卡點（有候選圖時附編號縮圖，FOX-176；art 工單的候選圖另有選圖回答表單 `#pickForm`：選定、指定修改、全部退回或直接寫，可附圖，FOX-218；一輪有多個資源時改成每個資源一區的 `#resourceForm`，候選圖在表單裡，FOX-292；回答附的圖在「Images sent with answers」卡片）、優先序、前提、條件（refactor／docs／art 工單顯示「Review-checked」與說明，不顯示 e2e 狀態，FOX-104）、測試、決定、後續事項、人工步驟（勾選、新增、刪除，FOX-75）、狀態移動、開工／驗收（有未完成的驗收前人工步驟時停用；runner 回報驗收進行中時忙碌，FOX-96）、session 與紀錄。
- 介面：property `data: {ticket, events, list?, answerImages?}`（沒有 `list`＝清單還沒到：前提與開工框顯示載入中，FOX-298）、`runner: RunnerBoard`（`{runners, order}`：各 runner 的狀態、名稱、上限與順序，FOX-106；開工是否停用，FOX-54；沒有 ranOn 的 ready 工單在開工旁有「開工於」runner 選單，FOX-59；有 ranOn 的 ready 工單有「改派到 X」，不能改派時停用並在 `span.reassign-off` 說明原因，FOX-65）、`repos: readonly Repo[]`、唯讀 `ticketId`；event `fox-ticket-action`（`TicketActionDetail`；含 `reassign {runner}`，FOX-65；以 `request` 發出，聽的一方用 `answer` 交回請求的 promise，發的按鈕忙碌到它結束（FOX-84））、`fox-ticket-edit`（`number`）、`fox-ticket-back`（`null`）、`fox-open-session`（`string`）。

### `fox-ticket-form`

- 檔案：`hub/web/src/ticket-form.ts`
- DOM：light
- 用途：草稿規格的手動編輯器（「編輯」），欄位只在換工單時填一次；類型（Kind，FOX-104）是一個 select；工單圖片用 `<fox-attach>`（圖片按鈕、貼到 Story、縮圖的 x 移除，FOX-97），儲存時整串送出。
- 介面：property `store: Store`、`repos: readonly Repo[]`、`ticket: Ticket`；event `fox-ticket-save`（`{id, spec: TicketSpecEdit}`；以 `request` 發出，聽的一方用 `answer` 交回請求的 promise，發的按鈕忙碌到它結束（FOX-84））、`fox-ticket-back`（`null`）。

### `fox-ticket-list`

- 檔案：`hub/web/src/ticket-list.ts`
- DOM：light
- 用途：工單分頁左欄：過期提示、＋ 新工單、Follow-ups 入口（`a.followups-entry`，樣式同清單列，打開時 `aria-current="page"`）、在線但需要注意的 runner 各一行並寫出原因（`div.autostart[data-runner]`，依 owner 的順序，以名稱開頭；自動開工暫停（開關在 Runner 分頁的卡上，FOX-105）、額度暫停、環境問題、「待命（Lab 離線 N 分，滿 30 分接手）」；正常的和離線的只在 header，FOX-367）、篩選、工單列（進行中或待開工而 `ranOn` 的 runner 離線時整列變淡，仍可點：`button.row.away`，FOX-262）。
- 介面：property `store: Store`、`repos: readonly Repo[]`、`tickets: TicketRow[]`、`found: TicketMatches | undefined`（hub 搜到的工單；沒有 = 沒在搜尋）、`active: number | "followups" | undefined`、`stale: boolean`、`runner: RunnerBoard`（`{runners, order}`）；event `fox-ticket-open`（`number`）、`fox-ticket-new`（`null`）、`fox-ticket-search`（`string`，搜尋框的字）。

### `fox-ticket-new`

- 檔案：`hub/web/src/ticket-new.ts`
- DOM：light
- 用途：＋ 新工單：想做什麼（可附圖片，FOX-95）與 repo，按「開始討論」開 planner。
- 介面：property `store: Store`、`repos: readonly Repo[]`；event `fox-ticket-plan`（`{repo, text, images}`，以 `request` 發出：聽的一方用 `answer` 交回開 planner 的 promise，開始討論忙碌到它結束）、`fox-ticket-back`（`null`）。

### `fox-tickets`

- 檔案：`hub/web/src/tickets.ts`
- DOM：light
- 用途：工單分頁：持有工單資料（`/admin/api/tickets`）並決定右側顯示詳細頁、編輯器或新工單。
- 介面：property `conn: DeviceConn`、`store: Store`、`repos: readonly Repo[]`、`onList?: (list: Ticket[]) => void`（每次載入清單後呼叫；有 runner 可用時不論哪個分頁都會載入，FOX-367）；method `show(id?)`（路由）、`load()`、`changed(id)`、`runnerChanged(back)`；event `fox-open-session`（`string`）。

### `fox-usage`

- 檔案：`hub/web/src/usage.ts`
- DOM：light
- 用途：用量分頁（FOX-98，`#/usage`）：每張工單的費用、四種 token（input／cache write／cache read／output）、命中率與寫入比，點工單列展開各 session（角色）的分項；頂端三列摘要（Tickets total、Planners (all)、All total）；時間篩選（Last 30 days 預設、每次載入都回到它／Last 7 days／All，工單依 updatedAt、planner 依最後活動）；表格是 `<fox-table>`（FOX-103：欄標題排序、再點反向，預設依編號新到舊）。
- 介面：method `load()`（讀 `/admin/api/tickets` 與 `/admin/api/usage`；分頁顯示時由 `FoxApp` 呼叫）。

### `fox-weekly`

- 檔案：`hub/web/src/weekly.ts`
- DOM：light
- 用途：Tests 分頁裡的 Weekly check 區塊（FOX-261）：設定（runner、星期幾、幾點、勾選的 repo；Save 由這個瀏覽器簽名並開啟、Turn off 關閉）、下次時間、每個 repo 最近一次的時間與結果（草稿連結、沒有值得做的、沒執行的原因）和那次對話的連結。
- 介面：property `key`、`repos`、`runners`、`toasts`（分頁的 `ToastFeed`，訊息顯示在那裡），由 `<fox-daily>` 設定；method `load()`（讀 `/admin/api/weekly`，由 `FoxDaily.load()` 呼叫）。
