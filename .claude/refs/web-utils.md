# 前端共用工具函式列表

`hub/web/src` 裡真正常被共用的工具函式。只為了讓人寫新函式前先找到已有的，不是所有 export 的清單。

收錄標準（兩者擇一）：

- 被兩個以上不同區塊 import。區塊＝對話（`chat.ts` 與它底下的 element）／工單（`tickets.ts`、`ticket-*.ts`）／runner（`runners.ts`、`runner-card.ts`）／app 外殼（`app.ts`、`pair.ts`、header 上的 element）。
- `.claude/rules/web.md`（前端規則）規定一律要用的模組裡的函式：`api.ts`（所有 HTTP）、`dom.ts`（DOM 只用 `el()` 建，重畫用 `reconcile` 等就地更新）、`router.ts`（hash 路由與連結）。這幾個檔案的函式整組收，即使某個函式目前只有一個區塊在用（測試不會替你檢查有沒有漏收：在這三個檔案加 export 時自己補進列表）。

看起來通用、但目前只有一個區塊在用的函式不收（例如 `markdown.ts`、`highlight.ts`、`unread.ts`、`ticket-util.ts` 裡工單專用的那些），等第二個區塊用到時再補進來。

## 規則

- 寫新工具函式前先查本列表，已有能用的就重用，不要另寫一個做同樣事的。
- 讓某個函式開始符合收錄標準（第二個區塊開始 import 它）或不再符合時，或改名、刪除、改簽名時，在同一個 commit 更新本列表。
- 每個函式寫所在檔案、簽名、一句用途。
- `hub/test/web-rules.e2e.ts`（e2e）檢查列出的每個函式在所寫的檔案裡確實有 export；「該不該收」靠判斷，測試不管。

## 列表

### `el`

- 檔案：`hub/web/src/dom.ts`
- 簽名：``el<K>(spec: K | `${K}.${string}`, attrs?: Record<string, string | boolean>, ...children: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K]``
- 用途：建 DOM 的唯一方式：`el("div.a.b", {attr}, ...children)`，文字一律當文字（不解析 HTML）。

### `pageVersion`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`pageVersion(): string | undefined`
- 用途：這一版前端的建置版本（模組網址 `/admin/static/<v>/…` 裡的 `<v>`）。

### `stylesheet`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`stylesheet(file: string): HTMLLinkElement`
- 用途：`<link rel=stylesheet>` 指向 `hub/web/assets/<file>` 帶版本的 `/admin/assets/<v>/` 路徑；shadow 元素在自己的 shadow root 裡載樣式用（FOX-57）。

### `icon`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`icon(name: string): SVGSVGElement`
- 用途：放一個 Lucide 圖示（FOX-85）：`<svg class="icon" aria-hidden="true">` 用 `<use>` 指向 sprite `icons.svg#<name>`（帶版本的 `/admin/assets/<v>/`），`currentColor`；圖示要先列在 `hub/web/icons.txt` 並重產 sprite。

### `setText`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`setText(n: Element, text: string): void`
- 用途：文字不同時才寫入，避免多餘的 DOM 更動。

### `showText`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`showText(n: Element, text: string): void`
- 用途：設文字，沒有文字時把節點藏起來。

### `reconcile`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`reconcile(parent: Element, children: (Node | string | null | undefined | false)[]): void`
- 用途：讓 `parent` 的子節點剛好是 `children`，已在位置上的節點不拔出來（保住輸入中的文字與焦點）。

### `busyUntil`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`busyUntil<T>(button: HTMLButtonElement, work: Promise<T>): Promise<T>`
- 用途：按鈕的忙碌約定（FOX-84）：`aria-busy="true"`＋`disabled` 到 `work` 結束，再把 `disabled` 放回原值；回傳 `work`。

### `BusyKeys`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`class BusyKeys { track<T>(key: string, work: Promise<T>): Promise<T>; get(key: string): Promise<unknown> | undefined; run<T>(key: string, button: HTMLButtonElement, work: Promise<T>): Promise<T>; mark<B extends HTMLButtonElement>(key: string, button: B): B }`
- 用途：每次 render 都重建按鈕的元素用（FOX-84）：依 key 記住還沒結束的請求，重建出來的同 key 按鈕用 `mark` 照樣顯示忙碌（`<fox-confirm>` 用 `get` 拿到請求交給它的 `wait`），重畫不會把送出中的按鈕畫回閒置。

### `request`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`request<T>(from: HTMLElement, type: string, detail: T): Promise<unknown>`
- 用途：發會冒泡的 `CustomEvent`，回傳聽的一方用 `answer` 交回的 promise（沒人交回就是已完成的 promise），讓發事件的按鈕知道請求何時結束（FOX-84）。

### `answer`

- 檔案：`hub/web/src/dom.ts`
- 簽名：`answer(e: Event, work: Promise<unknown>): void`
- 用途：在 `request` 發的事件的 listener 裡，把自己開始的請求交回給發事件的一方。

### `api`

- 檔案：`hub/web/src/api.ts`
- 簽名：`api(base: string, opts?: {fetch?: Fetch; onResponse?: (res: Response) => void; quiet?: boolean; redirect?: RequestRedirect}): <T>(method: string, path?: string, body?: unknown) => Promise<T>`
- 用途：前端唯一的 HTTP 路徑：帶 `X-Fox: 1`、JSON body，非 2xx 變成帶 hub `error` 文字與 `status` 的 Error。

### `apiHooks`

- 檔案：`hub/web/src/api.ts`
- 簽名：`apiHooks: {sent?: () => Promise<void> | undefined; answered?: (status: number) => void}`
- 用途：每次 `api()` 呼叫（`quiet` 的除外）送出前叫 `sent`（回傳 promise 就先等它）、收到回應時叫 `answered`；`<fox-app>` 的 `AccessSession` 用來判斷操作與登入過期（FOX-53）。

### `withTimeout`

- 檔案：`hub/web/src/api.ts`
- 簽名：`withTimeout<T>(p: Promise<T>, ms: number): Promise<T>`
- 用途：`p` 在 `ms` 內沒結果就以 `Error("timeout")` 拒絕（計時器一定清掉）；給不能讓頁面一直等的請求用。

### `parseRoute`

- 檔案：`hub/web/src/router.ts`
- 簽名：`parseRoute(hash: string): Route`
- 用途：把 `location.hash` 解析成分頁與其中的 session／工單；不認得的當對話。

### `routeHash`

- 檔案：`hub/web/src/router.ts`
- 簽名：`routeHash(r: Route): string`
- 用途：`parseRoute` 的反向：由 Route 組出 hash。

### `tabHash`

- 檔案：`hub/web/src/router.ts`
- 簽名：`tabHash(r: Route): string`
- 用途：離開某頁後，再按它的分頁按鈕會回到的 hash；概念與 Follow-ups 回到該分頁的清單（FOX-362），日報回到 `#/reports`（最新一份）。

### `followupsHref`

- 檔案：`hub/web/src/router.ts`
- 簽名：`followupsHref: string`
- 用途：Follow-ups 清單的連結 hash（`#/tickets/followups`，FOX-362）。

### `ticketHref`

- 檔案：`hub/web/src/router.ts`
- 簽名：`ticketHref(id: number): string`
- 用途：某張工單的連結 hash（`#/tickets/FOX-<id>`，FOX-66）。

### `readRoute`

- 檔案：`hub/web/src/router.ts`
- 簽名：`readRoute(): Route`
- 用途：`<fox-app>` 載入與 `hashchange` 時讀 `location.hash` 的路由；舊寫法的工單 hash 先用 `history.replaceState` 改成 `#/tickets/FOX-<id>`（不多一筆上一頁，FOX-66）。

### `sessionHref`

- 檔案：`hub/web/src/router.ts`
- 簽名：`sessionHref(id: string): string`
- 用途：某個 session 的連結 hash（`#/chat/<id>`）。

### `conceptHref`

- 檔案：`hub/web/src/router.ts`
- 簽名：`conceptHref(id: number): string`
- 用途：某個概念的連結 hash（`#/concepts/<id>`）。

### `reportHref`、`reportsListHref`

- 檔案：`hub/web/src/router.ts`
- 簽名：`reportHref(source: string, name: string): string`、`reportsListHref: string`
- 用途：一份日報或固定頁的網址（FOX-419），以及日報清單的網址（`#/reports` 會轉到最新一份，清單要用這個）。

### `navigate`

- 檔案：`hub/web/src/router.ts`
- 簽名：`navigate(hash: string, replace?: boolean): boolean`
- 用途：前往某個 hash（新的 history 項目，`<fox-app>` 從 `hashchange` 得知）；已在那裡就回 false、什麼都不做。`replace` 取代目前的 history 項目，上一頁會跳過離開的那頁（New chat 表單送出後用，FOX-139）。

### `lastRepo`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`lastRepo(store: Store, repos: readonly Repo[], concept?: number): string`
- 用途：給了 `concept` 就先用那個概念上次選的 repo（FOX-232），沒有或已不在名單上就用上次在任何地方選的 repo（名稱，FOX-59），再沒有就用第一個。

### `rememberRepo`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`rememberRepo(store: Store, name: string, repos: readonly Repo[]): void`
- 用途：記住選的 repo（只記名單上的）。

### `rememberConceptRepo`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`rememberConceptRepo(store: Store, id: number, name: string): void`
- 用途：記住某個概念自己上次選的 repo（FOX-232）；剛建好、還沒進頁面名單的也記。

### `repoOptionEls`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`repoOptionEls(value: string, repos: readonly Repo[]): HTMLOptionElement[]`
- 用途：repo 名單的選項，選中 `value`；名單外的值保留成自己的選項。

### `repoSelect`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`repoSelect(value: string, store: Store, repos: readonly Repo[], name?: string): HTMLSelectElement`
- 用途：repo 名單的 select（顯示名稱、值也是名稱，FOX-59），名單外的值保留成自己的選項，選了就記住。

### `refreshRepoSelect`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`refreshRepoSelect(sel: HTMLSelectElement, fallback: string, store: Store, repos: readonly Repo[]): void`
- 用途：名單變了時，把畫面上的 repo select 換成新選項；選的 repo 還在就保留，已不在名單（FOX-134：被刪）就改選 `fallback`。

### `repoCwd`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`repoCwd(name: string, repos: readonly Repo[]): string`
- 用途：名單上 repo 的 session cwd（名單上的相對家目錄路徑，runner 用自己的家目錄展開，FOX-59）；名單外的值原樣。

### `reloadRepos`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`reloadRepos(views: { repos: readonly Repo[] }[]): Promise<void>`
- 用途：重讀 hub 的 repo 名單（`fetchRepos`）並設給每個 view 的 `repos`（FOX-128：`{t:"repos"}` hint 時，三個 repo 選單不必重開頁面就看得到新 repo）。

### `noReposNote`

- 檔案：`hub/web/src/repos.ts`
- 簽名：`noReposNote(repos: readonly Repo[]): HTMLElement[]`
- 用途：repo 名單是空的時，表單裡說明原因的一段字（`p.no-repos.bad`）；有名單時是空陣列。

### `repoOptions`

- 檔案：`hub/web/src/ticket-filter.ts`
- 簽名：`repoOptions(list: readonly {repo: string}[], repos: readonly Repo[], by?: "name" | "path"): {value: string; name: string}[]`
- 用途：repo 篩選的選項：名單上的 repo（值依 `by`：工單用名稱、session 用名單路徑，FOX-59），加上 `list` 裡還有、名單外的 repo。

### `emit`

- 檔案：`hub/web/src/ticket-util.ts`
- 簽名：`emit<T>(from: HTMLElement, type: string, detail: T): void`
- 用途：從 element 發出會冒泡的 `CustomEvent`（往上告訴父層）。

### `rerunWhile`

- 檔案：`hub/web/src/ticket-util.ts`
- 簽名：`rerunWhile(cur: ReturnType<typeof setInterval> | undefined, on: boolean, render: () => void): ReturnType<typeof setInterval> | undefined`
- 用途：只隨時間變的畫面（額度、保留名額、待命分鐘數）在 `on` 時每 `RERUN_MS` 呼叫 `render`；已開著就沿用，關掉時清掉並回 undefined（FOX-77、FOX-81）。

### `dateTimeText`

- 檔案：`shared/src/time-text.ts`
- 簽名：`dateTimeText(iso: string, now?: Date): string`
- 用途：畫面上唯一的時刻格式（FOX-87）：本地時間，今年「12/4 13:27」、跨年「2025/12/4 13:27」，無法解析就原樣回傳。只要時刻的地方用同檔的 `hhmm`（「13:27」）。

### `durationText`

- 檔案：`shared/src/time-text.ts`
- 簽名：`durationText(ms: number, opts?: { minutes?: boolean | "floor" }): string`
- 用途：畫面上唯一的時間長度格式（FOX-87）：「45s」「5m3s」「2h10m」「1d2h」；`minutes` 只到分鐘、四捨五入、至少「1m」（額度剩餘時間）；`"floor"` 捨去（待命的離線分鐘數，不會提早顯示成已滿）。

### `plural`

- 檔案：`hub/web/src/plural.ts`
- 簽名：`plural(n: number, one: string, many?: string): string`
- 用途：英文的數量＋名詞（FOX-88）：「1 decision」「2 decisions」；`many` 給不規則複數，預設加 s。

### `firstMessageAttach`

- 檔案：`hub/web/src/attach.ts`
- 簽名：`firstMessageAttach(box: HTMLTextAreaElement, go: HTMLButtonElement): FoxAttach`
- 用途：表單第一則訊息的圖片（FOX-95：新對話、＋ 新工單）：回傳接 `box` 貼上的 `<fox-attach>`，`/` 開頭又帶圖時把送出鈕 `go` 停用並在 title 說原因。

### `formText`

- 檔案：`hub/web/src/form.ts`
- 簽名：`formText(data: FormData, name: string): string`
- 用途：從 `<fox-form>` 送出的 FormData 取文字欄位（沒有就 ""，換行統一成 LF）。

### `watchFormProblems`

- 檔案：`hub/web/src/form.ts`
- 簽名：`watchFormProblems(host: HTMLElement, change: (form: FoxForm, problem: string | undefined) => void): void`
- 用途：跟著 host 裡表單回報的問題：每次 `fox-form-invalid` 呼叫 `change(form, 問題)`，那個表單改好或離開頁面（`fox-form-valid`）時呼叫一次 `change(form, undefined)`。`ToastFeed` 與 `formToast`（`<fox-pair>` 自己那行）共用（FOX-86）。

### `ToastFeed`

- 檔案：`hub/web/src/toast-feed.ts`
- 簽名：`class ToastFeed { constructor(host: HTMLElement); readonly toast: FoxToast; error(text: string, action?: ToastAction): void; failure(text: string): void; outcome(text: string, tone: ToastTone): void; reconnecting(on: boolean): void }`
- 用途：分頁的 `<fox-toast>` 與它的訊息來源（FOX-86，各分頁共用）：host 把 `toast` 放進自己，回報動作錯誤（`error`，"" 清掉；`action` `{label, run}` 在訊息旁放一顆按鈕，FOX-344）、背景載入失敗（`failure`）與小動作的結果（`outcome`，FOX-205：成功約 2 秒後自己消失，失敗留到關掉；新的錯誤或表單問題會把它清掉）、頁面到 hub 斷線中（`reconnecting`，FOX-276：「Reconnecting…」）；host 裡表單的問題自己從 `fox-form-invalid`／`fox-form-valid` 收。顯示順序：`reconnecting` > `outcome` 的結果（蓋住其他訊息，消失後它們再出現）> 最新動作錯誤（新的表單問題會把它清掉）> 還沒解決的表單問題（最新的）> 載入失敗；關閉鈕（x 圖示）只收掉當下那條，同一問題再發生（再送出仍不合格、重載仍失敗）會再出現。

### `copyText`

- 檔案：`hub/web/src/code-copy.ts`
- 簽名：`copyText(text: string, toasts: ToastFeed): Promise<void>`
- 用途：複製一段文字，成功或失敗由分頁的 toast 說（`copyCodeOnClick` 與工單詳情 Artifacts 的「Copy command」共用，FOX-323）。

### `copyCodeOnClick`

- 檔案：`hub/web/src/code-copy.ts`
- 簽名：`copyCodeOnClick(host: HTMLElement, toasts: ToastFeed): void`
- 用途：點 host 裡的 markdown code block（`pre.md-code`）就複製原文，結果由分頁的 toast 說；拖曳選取時不複製（FOX-205，對話、Concepts 與工單共用）。

### `fillRunnerSelect`

- 檔案：`hub/web/src/runner-select.ts`
- 簽名：`fillRunnerSelect(select: HTMLSelectElement, runners: readonly {id: RunnerId; name: string}[]): void`
- 用途：讓 runner 選單的選項就是這些 runner（以名稱顯示，FOX-106）：已有的 option 原地保留（選擇不變），值為 "" 的「Auto」留在最前；新對話的 Runner 與工單詳情的「開工於」用，runner 新增、改名、撤銷時跟著更新。

### `runnerLabel`、`fillSettingRunner`

- 檔案：`hub/web/src/runner-select.ts`
- 簽名：`runnerLabel(runners: readonly SettingRunner[], id: RunnerId): string`、`fillSettingRunner(select: HTMLSelectElement, runners: readonly SettingRunner[], saved?: RunnerId): void`
- 用途：Tests 分頁兩個設定（每日測試、Weekly check）的 runner 名稱（撤銷的標「(revoked)」，不在名單的顯示 id）與選單：沒撤銷的 runner，加上已存的那台（撤銷了也留著），原本的選擇不變。

### `fillAgentSelect`

- 檔案：`hub/web/src/runner-select.ts`
- 簽名：`fillAgentSelect(select: HTMLSelectElement, runner: ChatRunner | undefined): void`
- 用途：新對話的 Agent 選單（FOX-177）：選項是那台 runner 開著 Chat 的 agent（`kind · id`），值為 "" 的「Auto」留在最前；沒選 runner 時把所在的 `fox-field` 藏起來。

### `tabButton`、`TAB_NAMES`

- 檔案：`hub/web/src/tab-button.ts`
- 簽名：`tabButton(tab: Tab, open: boolean, onOpen: () => void): HTMLAnchorElement`、`TAB_NAMES: Tab[]`
- 用途：分頁列的一個分頁（FOX-139）：`<a>`，`href` 固定是該分頁的首頁（FOX-306），一般左鍵或 Enter 攔下來呼叫 `onOpen`，帶修飾鍵的點擊與中鍵交給瀏覽器（開新分頁）；只有圖示，名稱在 `aria-label` 與 `title`，目前分頁有 `.active` 與 `aria-current="page"`；`TAB_NAMES` 是分頁列的順序。新分頁在這個檔案的 `TABS` 加名稱與圖示。

### `backButton`

- 檔案：`hub/web/src/back-button.ts`
- 簽名：`backButton(onclick: () => void): HTMLButtonElement`
- 用途：回到分頁清單的返回按鈕（FOX-273）：只有左箭頭，「List」在 `aria-label` 與 `title`；只在手機顯示，Repos 與 Reports 分頁則一直顯示（app.css 的 `.back`）。

### `themeButton`

- 檔案：`hub/web/src/theme-button.ts`
- 簽名：`themeButton(): HTMLButtonElement`
- 用途：頁首切換素色／狐狸主題的按鈕（FOX-288）；`aria-pressed` 是目前是否為狐狸主題。

### `logoButton`

- 檔案：`hub/web/src/logo-button.ts`
- 簽名：`logoButton(mascot: FoxMascot): HTMLButtonElement`
- 用途：頁首的 logo，點一下顯示或隱藏看板娘（FOX-318）；`aria-pressed` 是她目前是否顯示，外觀不變。

### `toggleTheme`

- 檔案：`hub/web/src/theme.ts`
- 簽名：`toggleTheme(): void`
- 用途：換成另一個主題並存進 localStorage；目前主題用同檔的 `foxTheme()` 讀。

### `startPlanner`

- 檔案：`hub/web/src/start-planner.ts`
- 簽名：`startPlanner(conn: DeviceConn, start: {cwd: string; prompt: string; title: string}, what: string, bind: (session: string) => Promise<unknown>): Promise<string>`
- 用途：開一個規劃 session 並用 `bind` 向 hub 登記它屬於什麼（後續事項、每日測試紀錄），回傳 session id；hub 不收時中斷並關閉它，錯誤裡用 `what` 說明（FOX-245，工單與 Tests 分頁共用）。

### `oneAtATime`

- 檔案：`hub/web/src/one-at-a-time.ts`
- 簽名：`oneAtATime(load: () => Promise<void>): () => Promise<void>`
- 用途：同一時間只跑一個載入，期間再被叫幾次都只在結束後多跑一次（FOX-296）；工單與概念的通知觸發的 HTTP 重載都用它，通知比回應快時請求才不會堆積。

### `HubValue`

- 檔案：`hub/web/src/hub-value.ts`
- 簽名：`new HubValue(box: HTMLInputElement)`；`value: string`、`follow(hubs: string): void`、`changed: boolean`
- 用途：顯示 hub 或 runner 的值、又能編輯的輸入框（FOX-303）：沒改過的框跟著新值走，改過的保留打的字；`changed` 是有東西要存（停用的框永遠沒有）。勾選框的值是 "true"／"false"。

### `cutSheet`

- 檔案：`hub/web/src/sheet.ts`
- 簽名：`cutSheet(src: string, frame: {width: number; ms: number | number[]}): Promise<Animation<PictureLink>>`
- 用途：把一張橫排的逐格圖（FOX-354）切成 `fox-animation` 能播的格；圖寬不是整數格、或時間的數量和格數不同就丟錯。

### `readMotion`

- 檔案：`hub/web/src/motion-player.ts`
- 簽名：`readMotion(text: string, src: (name: string) => string): Promise<LoadedMotion>`
- 用途：同 `loadMotion`，但動作資料的 JSON 已經在手上（`text`）。

### `loadMotion`

- 檔案：`hub/web/src/motion-player.ts`
- 簽名：`loadMotion(url: string, src: (name: string) => string): Promise<LoadedMotion>`
- 用途：從 `url` 載入一個動作（FOX-341，格式見 `art/motion.md`）的資料，再載入零件圖，交給 `MotionPlayer`；看板娘與工單圖片共用。

### `MotionPlayer`

- 檔案：`hub/web/src/motion-player.ts`
- 簽名：`new MotionPlayer(loaded: LoadedMotion, options?: PlayerOptions)`；`canvas`、`start()`、`stop()`、`finish(): {ms, over}`、`step(by: 1 | -1)`、`paused: boolean`、`rate: number`（設定）、`key: number`
- 用途：把一個動作畫在自己的 canvas 上，不認得任何角色。canvas 放進頁面後呼叫 `start()`，拿掉前呼叫 `stop()`；頁面在背景或 canvas 沒有大小時不畫；`finish()` 離開循環、播完後面的時間點。沒有 WebGL 時停在停留的那一張。

### `KeywordStore`

- 檔案：`hub/web/src/keyword-store.ts`
- 簽名：`new KeywordStore(conn: BrowserConn)`；`mark(roots: readonly Node[], repo: string): Promise<void>`、`markReport(roots: readonly Node[], own: Term[])`
- 用途：把已經顯示的文字標上關鍵字（FOX-429）：`mark` 只用那個 repo 的，`markReport` 用日報自己的名詞加上所有 repo 的。整頁一個，由 `FoxApp` 建好交給各分頁；讀不到就不標，也不報錯。

### `RepoReader`

- 檔案：`hub/web/src/repo-reader.ts`
- 簽名：`new RepoReader(conn, repo, {signal?, onwait?})`；`gallery(): Promise<RepoGallery>`、`file(path, commit): Promise<RepoFile>`
- 用途：用簽名指令讀一個 repo 的清單和檔案（`repo.gallery`、`repo.read`），大檔分段讀完再回傳。

### `itemView`

- 檔案：`hub/web/src/repo-picture.ts`
- 簽名：`itemView(item: GalleryItem, file: RepoFile, controls: boolean): Promise<Node>`
- 用途：`art/gallery.json` 的一項畫成圖或會播的動畫；只有一張圖時用同檔的 `still(file, alt)`。
