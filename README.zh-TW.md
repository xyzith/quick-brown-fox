<p align="center"><a href="README.md">English</a> | 繁體中文</p>

<p align="center">
  <img src="hub/web/assets/app-any-512.png" width="160" alt="Quick Brown Fox 的 logo：棕髮、有狐狸耳朵的角色，露出一隻琥珀色的眼睛">
</p>

<h1 align="center">Quick Brown Fox</h1>

<p align="center">自架的 coding agent 工單系統。</p>

<p align="center">
  <img src=".github/ticket-detail.png" alt="Quick Brown Fox 的工單頁面，使用 Fox 主題：暖棕色調，背景是一張秋天森林的圖。工單「Shopping list」正在 review：三條驗收條件都標示為 Passing，單元測試和端對端測試都沒有失敗，Accept (merge + deploy) 按鈕等著 owner 按下。看板娘 Brom Fox 是有狐狸耳朵和狐狸尾巴的年輕女性，單腳站在工單清單下方，用筆電打字。">
</p>

<p align="center"><em>一張完成的工單：每條驗收條件都顯示測試結果，owner 按下 Accept 就會合併並部署。</em></p>

你寫一張有驗收條件的工單，你自己機器上的 runner 就會在 git worktree 裡用 `claude` CLI 處理它：先寫端對端測試，再寫程式，最後 review。你用電腦或手機在網頁上看結果，然後按下 Accept：成果會 squash 到 repo 的 base branch、push 出去，再執行該 repo 的部署腳本。同一個網頁也能和 session 對話、查看每個帳號的額度，並且每天跑一次完整測試。

這是給單一 owner 使用的個人專案（可以讓好幾個人進來，但沒有角色之分：進得來的人都是 owner）。不保證提供支援。

## 整體架構

```
browser ──HTTPS──> Cloudflare (Access + Tunnel) ──> hub (127.0.0.1:3010)
                                                      ^
runner (any machine) ──WebSocket, through Cloudflare──┘
   └─ claude sessions, git worktrees, tests, deploy scripts
```

| 元件 | 執行位置 | 用途 |
|---|---|---|
| `hub/` | 一台永遠開著的機器 | 提供網頁、把工單存在 SQLite，並在瀏覽器和 runner 之間轉送訊息。它自己從不執行指令。 |
| `runner/` | 一台或多台機器 | 主動連到 hub，並執行 session。只執行由已配對瀏覽器簽章的指令。 |
| `shared/` | 兩邊都有 | 通訊協定的型別和簽章程式碼。 |

runner 可以和 hub 放在同一台機器。runner 不開任何 port，而是主動往外連到 hub。

## 需求

- hub 的機器和每台 runner 的機器都要是有 systemd 的 Linux。
- 每台機器都要有 Node 22 和 npm。預設使用 nvm 的 22.23.4；要用其他 Node 22 可以另外設定（見下文）。
- git，以及一個這些機器都連得到的 git remote，例如放著你自己那份本專案的 GitHub repo。runner 會把完成的工作 push 到它所處理的 repo 的 remote，所以它的金鑰需要那些 remote 的寫入權限。
- 每台 runner 的機器上都要有 bubblewrap（`sudo apt install bubblewrap`），而且一般使用者要能用它建立 user namespace。工單 session 和 repo 的 `.fox/` 腳本都在它的沙箱裡執行。沒有它，runner 不接工單，也不跑測試和每週檢查，Tickets 分頁上那台 runner 的那一行會寫出原因（有些系統會擋下這種 namespace，例如採用預設 AppArmor 設定的 Ubuntu 24.04，要先替 `bwrap` 開放）。`~/.claude` 裡的項目（例如 `settings.json`）如果是 symlink，那一行也會說明：session 可能換掉連結，所以那裡要放真正的檔案或目錄。
- 每台 runner 的機器上都要有 `claude` CLI 和一個 Claude 帳號。（`grok` CLI 可裝可不裝，給 Grok agent 用。）
- 一個放在 Cloudflare 上的網域，以及一條通到 hub 機器的 Cloudflare Tunnel。Cloudflare Access 是必要的：hub 只接受帶有有效 Access token 的請求，沒有其他登入方式。
- 瀏覽網頁要用最新版 Chrome，不支援其他瀏覽器。

## 安裝 hub

### 1. Cloudflare

在 Zero Trust 建立三個 Access application（self-hosted）。**先建好它們**，再加入 tunnel 的 route，這樣這個主機名稱就不會有對外公開的空窗：

| Application | Policy |
|---|---|
| `fox.example.com` | Allow，你的 email |
| `fox.example.com/admin` | Allow，你的 email；session duration 設為 24 小時 |
| `fox.example.com/runner` | Service Auth，所有 runner 共用一組 service token |

把 global session 設得比 24 小時長（例如一個月），網頁才能自己更新登入狀態；基於同樣的理由，把 `/admin` 這個 application 的 cookie SameSite 屬性設為 None。接著在 tunnel 裡把 `fox.example.com` 的 route 指到 `http://localhost:3010`。留著 service token 的 Client ID 和 Client Secret，設定 runner 時會用到。

### 2. 取得程式碼與設定

在 hub 的機器上，用之後要執行 hub 的使用者操作。remote 的名稱必須是 `fox-sync`：

```bash
git clone -o fox-sync <git url of your copy> ~/workspace/fox
cd ~/workspace/fox
npm ci
mkdir -p ~/.config
cp hub/.env.example ~/.config/fox.env
chmod 600 ~/.config/fox.env
```

`<git url of your copy>` 換成你自己那份 repo 的 Git URL。接著填寫 `~/.config/fox.env`：

| 變數 | 值 |
|---|---|
| `ACCESS_TEAM_DOMAIN` | `https://<your team>.cloudflareaccess.com`，`<your team>` 換成你的 team 名稱 |
| `ACCESS_AUD_HUB`、`ACCESS_AUD_ADMIN`、`ACCESS_AUD_RUNNER` | 依序是上面三個 application 各自的 Application Audience (AUD) tag |
| `OWNER_EMAILS` | 誰可以使用，用逗號分隔 |
| `HOST`、`PORT` | 維持 `127.0.0.1` 和 `3010`；位址不是 loopback 時，hub 會拒絕啟動 |

### 3. 部署

`deploy/deploy.sh` 會安裝 systemd user unit `fox.service` 和每日資料庫快照、建置網頁，並啟動 hub。它不需要 `sudo`；只有 `enable-linger` 需要，而且只要一次。

```bash
sudo loginctl enable-linger $USER   # once: runs the hub from boot, without a login
DEPLOY_HOST=local deploy/deploy.sh
```

`enable-linger` 只需要執行一次，讓 hub 開機後不用登入就會執行。

之後的版本也用同樣的方式部署：把 `main` push 到 `fox-sync`，再從該 commit 的乾淨 checkout 執行這支腳本。它也可以在另一台機器上執行，透過 ssh 連到 hub 的機器。設定來自環境變數；沒有設定 `DEPLOY_HOST` 時，則來自 `~/.config/fox/deploy.env`：

| 變數 | 意義 | 預設值 |
|---|---|---|
| `DEPLOY_HOST` | hub 機器的 ssh host；如果就在那台機器上執行，填 `local` | 必填 |
| `DEPLOY_DIR` | hub 在那台機器上的 checkout，可以是絕對路徑，或相對於家目錄的路徑 | `workspace/fox` |
| `DEPLOY_NODE_BIN` | 那台機器上放 Node 22 的 `node` 和 `npm` 的目錄 | 有裝 nvm 的 22.23.4 就用它，否則用 `PATH` 上的 `node` |

hub 還不是 user unit 時安裝的機器上，會留有系統 unit `/etc/systemd/system/fox.service`。下一次部署會先停止並移除它，再啟動 user unit，只有這一次需要免密碼 `sudo`。不能免密碼時，部署會在改動任何東西之前停下，並印出要手動執行的指令。

hub 的 log 用 `journalctl --user -u fox` 看。資料庫是 `~/.local/state/fox/hub.db`，快照放在它旁邊的 `backup/`。

## 安裝 runner

在每台要執行 session 的機器上，用之後要執行 session 的使用者操作：

1. 取得一份 checkout。在 hub 的機器上直接用 hub 的那份；在其他機器上：

   ```bash
   git clone -o fox-sync <git url of your copy> ~/workspace/fox
   cd ~/workspace/fox && npm ci
   ```

2. 建立 `~/.config/fox-runner/env`，權限設為 600：

   ```bash
   HUB_URL=wss://fox.example.com/runner/ws
   CF_ACCESS_CLIENT_ID=<the service token's Client ID>
   CF_ACCESS_CLIENT_SECRET=<its Client Secret>
   ```

   後兩行填入前面留下的 service token 的 Client ID 和 Client Secret。

3. 安裝使用者 unit 並啟動：

   ```bash
   mkdir -p ~/.config/systemd/user
   ln -s ~/workspace/fox/runner/deploy/fox-runner.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now fox-runner
   sudo loginctl enable-linger $USER
   ```

   如果 checkout、Node 或 `claude` 放在別的位置，請加一個 drop-in，不要直接改 unit；寫法在 `runner/deploy/fox-runner.service` 的檔頭，那裡也說明怎麼在同一台機器上跑第二個 runner。

4. 打開 `https://fox.example.com/admin` 的 Runner 分頁。runner 會在「Add runner」底下等候：把畫面上的配對碼和 `journalctl --user -u fox-runner` 裡的配對碼比對，確認一致後替它命名並核准。
5. 從 runner 的卡片把瀏覽器和它配對：畫面會顯示一組配對碼，在 runner 的終端機執行 `fox-runner pair` 並輸入。瀏覽器會產生一把永遠不會離開它的簽章金鑰；runner 只聽從已配對的瀏覽器。
6. 在同一張卡片上新增一個 agent，並讓它登入你的 Claude 帳號。

之後 runner 會自己更新：hub 換到較新的 commit 時，runner 一閒下來就會跟著更新。

## 加入瀏覽器或另一台 runner

所有 runner 共用一份已配對瀏覽器的名單，所以每個新瀏覽器或新 runner 都只要配對一次。

1. 先建立一次名單：在已經和每台 runner 配對的瀏覽器打開 Runner 分頁，在 Devices 底下按「Create shared list」。畫面會列出所有 runner 的裝置，確認每一個你都認得再按確認。之前配對過的其他瀏覽器，要各自在同一個地方按一次「Add from the runners」。
2. 新瀏覽器：用它打開 `/admin`，按「Request to join」，畫面會顯示 16 個字元的驗證碼。在名單上的瀏覽器裡，Runner 分頁的 Devices 會出現同一個請求：驗證碼完全相同，才在那裡按 Approve，並在新瀏覽器按「The codes match」。之後每台 runner 都接受它的指令。
3. 新 runner：照上面的步驟核准它，再和名單上任何一個瀏覽器配對，其他瀏覽器就會一起帶過去。

離線的 runner 會在重新連線時補上名單的變更。

## 加入 repo

在 Repos 分頁按 Add repo，填入名稱、Git URL 和路徑；runner 第一次需要它時會自己 clone。該 repo 必須有 `.fox/test-unit` 和 `.fox/test-e2e` 這兩支腳本：見 [`runner/prompts/ticket/onboarding.md`](runner/prompts/ticket/onboarding.md)。

如果 Accept 之後要部署，就在該 repo 的頁面填 Deploy script。它會在執行工單的那台 runner 上執行。如果只有一台機器能部署這個 repo，就在 Deploy on 選那台的 runner：之後不論工單由哪台 runner 執行，每次 Accept 都由它部署 base branch 的最新版。那台 runner 離線時，成果仍會合併並 push，工單留在 In review；等它上線後再按一次 Accept。

### 在 Claude 雲端跑 repo 的測試（選用）

repo 的每日完整測試和工單的 e2e 測試可以改在 Claude 雲端任務裡跑，不佔用 runner。所有 repo 共用一個任務。

1. 在 claude.ai 建一個有 API 觸發的雲端任務。把要在雲端測試的 repo 都加進去，也要加入你的這份 repo（script 在裡面），並貼上 [`.claude/scripts/cloud/daily-test/prompt.txt`](.claude/scripts/cloud/daily-test/prompt.txt) 當作 prompt。Claude GitHub App 要有這些 repo 的存取權，任務也要能 push `claude/` 開頭的 branch。
2. 在任務的雲端環境設定 `BASH_DEFAULT_TIMEOUT_MS=7200000`，並允許連到各 repo 準備環境時要下載的主機。這個 repo 需要 `cdn.playwright.dev` 和 `playwright.download.prss.microsoft.com`。
3. 至少在一台 runner 的 `~/.config/fox-runner/env` 加上觸發設定，然後重啟那台 runner。token 只留在那台機器上，hub 不會看到。

   ```bash
   DAILY_CLOUD_URL=<the trigger's URL>
   DAILY_CLOUD_TOKEN=<its token>
   ```

4. 在 Tests 分頁該 repo 那一列開啟「Claude cloud」。同一張表也顯示每個 repo 的測試現在會在哪裡跑。

有觸發設定的 runner 都不在線時，測試照常在 runner 上跑。雲端沒有成功啟動或沒有交回結果時會回報錯誤，不會改在 runner 上重跑。一個任務每小時最多啟動 30 次。repo 在新機器上需要的東西由它的 `.fox/worktree-setup` 安裝。

## 安全模型與它的限制

有哪些保護：

- hub 只在 loopback 上監聽，並且自己檢查每個請求的 Access token（簽章、issuer、audience、期限），再用 `OWNER_EMAILS` 核對 email。
- service token 只能讓 runner 連得到 hub，不代表已獲核准。它是哪一個 runner，由它自己的金鑰決定，而那把金鑰要由你親手核准。
- 給 runner 的指令由已配對的瀏覽器簽章，並由 runner 驗證。hub 只負責轉送，無法捏造或竄改指令。
- 已配對瀏覽器的名單也有簽章，由已在名單上的瀏覽器簽署，每一版都指明它的前一版。runner 只接受由它已信任的裝置簽署、而且比較新的版本。hub 只存放和轉送名單，不能加入、移除或替換裝置，也不能用舊版名單讓已移除的裝置回來。通過 Access 登入不等於配對。
- 瀏覽器加入時要比對的驗證碼涵蓋它的金鑰和名單。hub 換掉其中任何一個，兩邊的驗證碼就不一樣。
- repo 的 deploy script 和 Deploy on 指定的 runner 也用同樣的方式簽章。負責部署的 runner 會自己驗證這個簽章；有設定 Deploy on 時，還會確認指定的就是它自己；由另一台 runner 請它部署時，也會確認那個 commit 已經在 base branch 上。
- 工單 session、每週檢查的 session 和 repo 的 `.fox/` 腳本都在 [bubblewrap](https://github.com/containers/bubblewrap) 沙箱裡執行。它們工作時沒有人在旁邊看著。
  - 它們可以寫自己的 git worktree、一個暫存目錄、套件快取（`~/.npm`、`~/.cache`（Playwright 的瀏覽器除外）、`~/.cargo` 裡的 `registry` 和 `git`）和 agent CLI 自己的狀態。在 repo 的 `.git` 裡可以 commit，但不能改 `config` 和 `hooks`。家目錄的其他部分是唯讀的，包括 agent CLI 的全域設定。每週檢查完全不能寫 repo。
  - 它們看不到 `~/.ssh`、`gh` 的登入、hub 和 runner 的設定、金鑰與配對資料、工單的資料庫和它的快照，以及其他 Claude 帳號的設定目錄（名稱是 `~/.claude-…` 的）。`.fox/` 腳本完全看不到 Claude 的登入和 `~/.claude.json`。
  - 它們不能用 `sudo` 和 systemd user bus，也碰不到沙箱外的程序。
  - 沙箱建不起來時什麼都不會執行，不會改成不用沙箱執行。
  - 工單 session 執行期間，如果你改了 agent CLI 的設定（例如 `~/.claude/settings.json`），runner 會停掉那個 session，再用新的沙箱接續。
  - 同一台 runner 上的其他 Claude 帳號用的是 `~/.claude` 裡設定、skill 和外掛的複本。要改請改 `~/.claude`：在那個帳號的聊天裡改的，只維持到它下一個 session 開始。

有哪些無法防範：

- **你自己在網頁上開啟的對話，擁有 runner 使用者帳號的完整權限**：聊天、規劃和其他對話都沒有沙箱，也沒有權限確認提示，該帳號能讀取、修改和刪除的東西它們都可以，包括帳號的 ssh 金鑰和各種登入憑證。如果你無法接受，請使用專用的帳號或機器。
- **deploy script 也在沙箱外執行**：你按下 Accept 之後，它以該帳號的完整權限執行。它是你在 Repos 分頁簽章過的那一份，但它通常會執行 repo 裡的程式碼，包括剛驗收的工單所寫的。
- 沙箱不限制網路，而沙箱裡的 session 讀得到 agent CLI 自己的登入憑證、repo，以及家目錄裡上面沒有列出的所有檔案。被誤導的 session 仍然可能把這些內容送到外面。
- 沙箱裡的工作留在套件快取裡的東西，之後的執行會用到；如果你自己也用同一份快取，你也會用到。
- 系統會要求 session 不要 `git push`，直接下這個指令也會被拒絕。但這只是減速丘，不是一道牆。
- session 會讀取 repo、網頁和工具的輸出，其中的文字可能試圖左右它的行為。只加入你信任的 repo，並在按下 Accept 之前看過改動。
- 負責簽章的網頁程式碼也是由 hub 提供的。如果有人控制了 hub 或它的 Cloudflare 帳號，就能送出被竄改的網頁，而你下次打開時，那個網頁就可能簽署指令。
- Deploy on 指定的 runner 不會驗證你是否按過 Accept。控制了 hub 的人可以讓它重新部署 base branch 的最新版，但不能換成別的 script、舊版本或你還沒接受的成果。比它看過的更舊的 repo 設定，它也會拒絕。
- hub 看得到它轉送的內容：工單存在 hub 上，session 的內容也會經過它，控制那台機器的人都讀得到。TLS 在 Cloudflare 終止，所以 Cloudflare 也讀得到這些流量。
- 已配對的瀏覽器握有執行指令的權力。誰控制了那個瀏覽器的 profile 和你的 Access 登入，就控制了你的 runner。它也能把別的裝置加進名單，之後每台 runner 都會聽從那些裝置，包括它自己從未配對過的 runner。
- 要取消某個瀏覽器的權限，請在 Runner 分頁的 Devices 按它那一項的 Remove。離線的 runner 在重新連線之前仍然信任它。它簽過的 repo 設定、Weekly check 設定和工單核准都會失效；對話框會列出這些項目，由你重新儲存或核准。

## 開發

```bash
npm ci
npm test
npm run typecheck
npx biome check
```

端對端測試由 `.fox/test-e2e` 執行（`--list` 列出測試檔，用檔案當參數可以只跑其中幾個）；瀏覽器測試需要 Chromium，用 `cd runner && npx playwright install chromium` 安裝。修改程式碼的規則在 [`AGENTS.md`](AGENTS.md) 和 `.claude/`，有一部分是中文。

## 授權

[MIT](LICENSE)
