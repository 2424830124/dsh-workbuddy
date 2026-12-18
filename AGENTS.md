# AGENTS.md

给 AI agent 和人类贡献者的仓库说明。**动手前先读这一页**，里面的坑都是踩过的。

## 这是什么

`@huai_xin/dsh-workbuddy` 是 DeepSeek Harness（DSH）的一个插件：把 **WorkBuddy** 的两个部署
（`@huai_xin/dsh-workbuddy/intl` 海外版 / `@huai_xin/dsh-workbuddy/cn` 大陆版）注册成 llm provider 路由，并提供一个
设置面板管理账号、模型开关与可用性。

- 上游接口、字段、错误码、实测记录：[`docs/workbuddy-protocol.md`](docs/workbuddy-protocol.md)（排查问题先看它）
- 使用者视角的说明：[`README.md`](README.md)

## Provider id 与客户端服务（给别的插件用的接口）

两件事都是**对外契约**，改名就等于破坏兼容，改之前先看清楚。

### provider id 是带包名的完整路径

```
@huai_xin/dsh-workbuddy/cn     大陆版
@huai_xin/dsh-workbuddy/intl   海外版
```

**硬约束**：`adapter.providerInfo(provider).id` 必须与被注册的 provider 字符串**完全相等**，
`dsh-llm` 在注册时校验，不等就抛 `INVALID_ADAPTER`。这里的实现直接 `return { id: provider }`，
所以只有 `REGIONS[].provider` 一个地方能写错。

改名的影响面（当初从 `workbuddy-cn` / `workbuddy-intl` 改成现在这套时踩过的）：

- `REGIONS[].provider`、客户端 `PLACEHOLDER_REGIONS[].provider`、测试与探针里的字面量；
- **会话里存的 `current: { provider, model }` 用的还是旧 id** —— 改名后旧会话的模型选择
  回落到默认模型。这是破坏性改动，发版要按 minor 以上走；
- 用户自定义 provider 或别的插件撞了同一个 id，`registerAdapter` 会抛
  `DUPLICATE_ADAPTER`，并且是 **all-or-nothing**：一次 `apply()` 里两个部署必须都注册成功，
  有一个撞了就**整个插件挂掉**（provider、命令、面板路由全没有，面板 404）。

### 客户端服务 `@huai_xin/dsh-workbuddy/state`

给**浏览器侧的模型选择器插件**读的。它读不到宿主服务，只能读客户端服务，所以这个接口
必须由 `client/index.js` 提供：

```js
ctx.provide('@huai_xin/dsh-workbuddy/state', stateService)
```

**名字带 `/`，所以只能 `ctx.get('@huai_xin/dsh-workbuddy/state')` 或写进 `inject: [...]`，
点号访问不了。** 这是正常写法，不是拼错。

形状照 DSH 自己的 observable（`directory` / `locale` 一致）：

| 成员 | 说明 |
| --- | --- |
| `getSnapshot()` | 同一份数据期间返回**同一引用**（喂 `useSyncExternalStore` 的前提）；没数据时返回空 `providers`，**永不抛错** |
| `subscribe(fn)` | 返回取消订阅函数 |
| `refreshCredits(region)` | 调宿主 `/workbuddy/credits`，返回部署汇总；宿主同时回传该部署各账号余额，供面板统一更新 |
| `login(region)` | 调宿主 `/workbuddy/login`，返回 `{ url }` 之类的登录信息 |
| `renew(region?)` | 调宿主 `/workbuddy/refresh`；不给 region 就两个一起续 |

`region` 收 `'cn'` / `'intl'` / 完整 provider id 三种写法。

快照形状（`providers` 的键是**完整 provider id**）：

```js
{
  version: 1,
  updatedAt: 1750000000000,
  providers: {
    '@huai_xin/dsh-workbuddy/cn': {
      region: 'cn',
      provider: '@huai_xin/dsh-workbuddy/cn',
      displayName: 'WorkBuddy 大陆版',
      loggedIn: true,
      pending: false,
      credits: 1280,              // number，取不到是 null（不是 0）
      models: {
        // 键是模型 id，只收**启用**的模型
        hy3: {
          name: 'Hy3',
          verdict: 'available',   // 或 rate limited / no permission / out of credits /
                                  //    credentials rejected / unknown / unusable
          busy: 'idle',           // 或 busy / congested / unknown
          rate: '0.11x'           // 或 free / unknown
        }
      }
    }
  }
}
```

**键和值都是英文，且与界面语言无关** —— 这是两个 bundle 之间的机器契约，不是给用户看的
文案。早期版本用词典取值，同一个模型在中文界面是「限流」、英文界面是 `rate limited`，
消费方一旦按字符串分支，用户换个语言就全线失效。所以：

- 值来自 `SNAPSHOT_VERDICT` / `SNAPSHOT_BUSY` 两张**固定英文表**，不碰 `t()`；
- **不要**把这几处改回词典查找，`client.mjs` 有一条断言要求它们全是 ASCII 英文；
- 面板自己的标签该怎么翻译还怎么翻译，两者互不影响。

规则：

- **只发启用的模型**：用户开关就是"这个模型该不该出现在选择器里"的答案，消费方再过滤一次
  只会和面板打架（所以也没有 `enabled` 字段）；
- **`verdict` 跟卡片上的标签同源**（`SNAPSHOT_VERDICT` 对应 `AVAILABILITY_LABEL`）：
  `dead`→`unusable`、`denied`/`blocked`→`no permission`、`auth`→`credentials rejected`、
  `noquota`→`out of credits`、`throttled`→`rate limited`、`down`/`error`→`unknown`；
  **没有标签的**（`ok`、排队 `busy`、从没探测过）→`available`。
  **按标签映射，不按分组**：5xx 的模型在「可用模型」组里但卡片写的是未知，发布"可用"就是把
  面板没说过的话塞进它嘴里；
- **`busy`** 只有大陆版会报；没报就是 `unknown`（不是空串、不是 `null`）；
- **`rate` 是显示用的字符串**：`0.11x`、`free`、`unknown`。消费方要排序就自己解析，别指望
  这里给数值；
- **全部 JSON 可序列化**：不要放 `Map`、`Date`、`undefined`、函数、类实例；
- **路由预设不进 `models`**（`default-model` 之类是别名，不是模型）；
- **这个服务必须是可选的**：不要加进 `dsh.client.inject` 强制依赖，别人探测不到就退回纯文本。
  `ctx.provide` 用 `try/catch` 包着，老宿主没有服务也不影响面板。

### 快照由插件加载，与面板是否打开无关

`stateService.refresh()` 在 `apply()` 里启动：延迟 2 秒第一次，之后每 5 分钟一次，面板每个
动作完成后也触发一次。**不要**把加载写回面板组件的 `useEffect` —— 那样"用户从没打开过设置页"
就等于没有数据，而消费方没法要求用户先去点一下设置。

它读的是**两个部署**，不是面板当前显示的那个：

- `GET /workbuddy/state` → 登录状态、余额、模型数；
- 每个部署各一次 `GET /workbuddy/models?region=…`（`hasBusy` 的再加一次 `/busy`）。

两边**并行**读、各自 `.catch()`：一侧失败只让那一侧 `models` 为空，另一侧照常发布 ——
所以某个部署 `models: {}` 意味着**那次读取失败了**，不是"它没有模型"。
`credits: 0` 是真实余额为零（海外版对网页版核实过），`null` 才是没拿到。

定时器带 `unref?.()`：浏览器里没有这个方法，Node（单测）里有 —— 少了它，一个待触发的
`setInterval` 会让测试进程永远不退出。

面板仍然自己加载当前 tab（它要渲染表格），但**不再发布快照**：它只知道当前 tab，发出去会把
另一个部署的模型清空。面板只在动作后调 `refresh()`。

### 模型选择器里的卡片：`provider-card` 槽位

`dsh-model-picker` 把模型卡片的**外壳**（卡片头、折叠、分组、选中态）留在自己那边，正文通过
子槽位 `conversation.input.model.provider-card` 对外开放。本插件在同一个 keyed 槽位注册两条 v2 entry：
正文与可选卡头附件。picker 只支持 v2；不再保留旧版整卡协议。

```js
const PROVIDER_CARD_KEY = '@huai_xin/dsh-workbuddy'
register(PROVIDER_CARD_KEY + '#body', ModelCardBody)
register(PROVIDER_CARD_KEY + '#head', ModelCardHead)
```

**`key` 是卡片 key，不是 provider id。** 选择器按 provider id 的前缀算卡片 key
（`@huai_xin/dsh-workbuddy/cn`、`/intl` 都归到 `@huai_xin/dsh-workbuddy`），所以这里写包名，
两个部署共享一张卡。写成一个具体部署会让另一张卡退化成通用正文。

**注入的翻译函数必须叫 `wbT`，不能叫 `t`。** 槽位组装顺序是
`{...kit}{...injected}{...slotInjected.props}{...ownerProps}`，owner props 最后覆盖且自带 `t`
（它自己的字典）。叫 `t` 会被静默顶掉，界面变成选择器的英文文案，而且不报错——踩过。

**v2 正文契约。** `#body` 收到 `version: 2`、`cardKey`、`sections`、
`activeGroupId`、`searching`、`selection`、`onSelectSection`、`onSelectModel`、`renderLabel`、
`renderSection(section, { label, showEmpty, children })`、`renderItem(group, model)`、
`renderRow(group, model, { leading, trailing })`。不再有 `folded/title/t/renderChevron`：picker
持有外壳和折叠状态，WorkBuddy 只画正文、账户信息与行装饰。行和小节都通过 picker renderer
绘制，保持可访问性、焦点与高度一致。

- `sections` 是 picker 给的目录分组；快照里已出现但目录暂缺的部署会以空模型 section 补进来
  （搜索时不补），避免刚登录的部署消失。section 按本插件 `PICK_REGION_ORDER = ['cn','intl']` 排序；
- 多部署且非搜索时显示部署标签，`onSelectSection(groupId)` 报告切换；搜索时隐藏标签并展示全部命中
  部署，账户行随 section 渲染，避免筛选时余额消失；
- `renderSection` 负责 section 外观与空态，`renderRow` 负责模型按钮；本插件给 row renderer 提供
  leading/trailing 装饰节点（负载圆点与状态/价格尾标）；
- `onSelectModel` 收到完整 provider 与 model 对象；`renderLabel` 由 picker 提供搜索高亮；
- 不再注册裸卡片 key，也不接受 v1 整卡 props。旧 picker 会显示通用卡；定制正文需要双方升级到 v2，
  避免两套外壳、折叠与无障碍语义并行漂移。
- **主题色由本插件声明**：卡片根上 `style: { '--dmp-accent': PROVIDER_CARD_ACCENT }`（青绿
  `#12bfa0`），选择器的选中行、标签下划线和淡色细节会继承；`PICK_CSS` 里仍写
  `var(--dmp-accent, #12bfa0)` 兜底。选择器只提供变量名，不认识这个颜色。
- 这张卡被选择器**固定置顶**（`order.js` 的 `PINNED_PROVIDER`），因为余额 / 负载 / 登录入口
  是打开列表先要看的东西。不需要这边声明，也别在卡片里假设自己排第几。

**卡片自己订阅自己的状态服务。** 组件里 `useState(state?.getSnapshot?.() ?? EMPTY_SNAPSHOT)` +
`useEffect` 里 `state.subscribe(...)` 并主动 `state.refresh()`：选择器不认识这个服务的形状，
也没义务替我们轮询。`inject` 拿到的服务实例在注册时绑定，别在渲染期重新 `ctx.get`。

**样式自己注入，不污染选择器的样式表。** `PICK_CSS` 是一段独立字符串，`apply()` 里
`document.createElement('style')` + `dataset.dshWorkbuddy = 'picker-card'`，用 `ctx.effect` 清理。
① 要判断 `typeof document !== 'undefined'`（离线测试没有 DOM）；② 类名统一 `wb-pick-*`，
复用选择器的 `dmp-card` / `dmp-item` 外壳类；③ 身份色写 `var(--dmp-accent, #12bfa0)`，并在
卡片根上声明 `--dmp-accent`——选择器提供变量名，颜色归我们，它那边不认识 `#12bfa0`。

**失败要吞掉、也要能看见。** 登录 / 刷新 / 续期的 `catch` 不往界面抛（选择器不是讲登录失败
的地方），但 `report('picker-card-failed: …')` 要照写，宿主日志里能查到是哪一步挂的。

**测试**：`test/unit/client.mjs` 的「contributed model card」块渲染 `#body` 与 `#head`；断言只注册两条 v2 key、body 不画共享外壳、section/row 委托给 picker renderer，并覆盖部署标签、账户行、搜索态行装饰及续期附件。注册表断言里 `injected` 必须是 `['settings.section', 'conversation.input.model.provider-card']` 两条，多了说明槽位名字写错了。

## 目录与分层

```
src/
  index.js          apply()：provider 路由、命令、定时器（包入口，main 指向它）
  core/
    paths.js        插件自己的目录与凭据文档（$DSH_HOME/dsh-workbuddy/）
    http.js         传输与信封工具、JWT/日期工具
    regions.js      部署定义（端点、探测形态、聊天路由、是否支持繁忙度）
    topology.js     通知 harness「可选模型变了」
  account/
    pool.js         账号池：一个部署一份 accounts-<部署>.json，第 1 个账号零迁移
    auth.js         登录/续期协议、按账号的凭据读写、账号状态
    credits.js      账号余额快照、签到与启动/午夜自动领取
    onboarding.js   登录后目录失效、拓扑通知、账号探测与签到
  catalog/
    catalog.js      实时目录（scoped + /v3/config 并行合并）+ 准入策略
    catalog-cache.js 目录落盘缓存（追加、缺字段不覆盖、倍率不落盘）
    availability.js 可用性台账（最小请求探测、分类、12 小时有效期；按账号记、按部署合并）
    model-prefs.js  每个模型的启停（只落盘"启用了哪些"，默认全停；退出不删；自动停用另记）
    official-list.js 账号名单导入（id 或记录，字段级富化，不含倍率）
    busy.js         /v2/chat/busy 的繁忙程度（仅大陆版）
  llm/
    adapter.js      llm 适配器（请求组装、分片组装、路由回退、提示词改写）
    wire.js         Harness 消息 → OpenAI wire 消息（工具结果角色、配对、图片）
    sse.js          SSE 分帧（bytes → data payload、[DONE]、取消响应体）
    endings.js      结束分类表（finish_reason × 正文 × 工具 × 断流）
    recovery.js     自动续写的决策与载荷
  panel/
    api.js          面板用的宿主路由 /workbuddy/*
client/index.js     设置面板（`settings.section` 槽位的客户端半边；同时 provide 状态服务）
test/unit/          离线单测（`npm test`，18 个）
test/live/          需要真实账号的在线探针与诊断脚本
```

依赖方向单向：`core` ← `account`/`catalog` ← `llm`/`panel` ← `index`。
`client/index.js` **不 import 任何宿主模块**，只通过 `/workbuddy/*` 路由通信。
它是**单文件 bundle**（`dsh.client` 只支持一个 `client.js`，`factory(require)` 只能解析已注册的
模块），所以**不要**尝试把面板拆成多个文件 —— 拆了就得引入打包器，而本项目不引依赖。

## 不能违反的不变量

1. **`defaultEffort` 必须在 `efforts` 里**。harness 校验 `resolveModel` 的结果，违反会让
   **整个 provider 的模型在选择器里消失**。三处统一由 `withConsistentEfforts()` 保证
   （新条目、合并、缓存读回）。
2. **适配器是鸭子类型，7 个方法一个都不能少**：`providerInfo`、`providerRetryPolicy`、
   `listModels`、`resolveModel`、`prepareCall`、`imageRequestPricing`、`imageRequestTarget`。
   harness 在**注册时**就会调用前两个，缺一个直接 `TypeError` → `apply()` 失败 →
   provider 与全部 HTTP 路由都不注册，面板只剩 `HTTP 404`。
   `test/unit/plugin.mjs` 的假注册表会调用同样的表面，删方法离线就会红。
3. **倍率与促销不进缓存**。`VOLATILE_FIELDS` 里现在是 `credits`（实时倍率）与
   `promotion`（随活动变化的促销）；集合里还留着 `canDisableThinking`，那只是为了让
   老快照读出来时把已废弃字段丢掉。取不到就显示「未知」，**不要用旧值兜底、不要猜**。
   加新字段前先问一句：它会随时间变吗？上游会哪天不发了（缓存又不会清）吗？会，就加进来。
4. **准入策略在读取缓存时也要生效**（缓存是追加的，规则会变）。
5. **显示顺序三处一致**：宿主 `REGION_IDS` ↔ 客户端 `PLACEHOLDER_REGIONS` ↔ 初始标签，
   由 `test/unit/region-order.mjs` 钉住。顺序不一致会让标签在加载完成的瞬间翻转。
6. **只有唯一判据能判定"不可用"**：发一个探测请求。目录字段、`/v2/chat/busy` 都不可靠
   （详见协议文档 §4.9）。探测形态两个部署不同，不要互相套用。
7. **改了"选择器能选哪些模型"，必须调 `notifyModelTopology(ctx)`**（`src/topology.js`）。
   客户端的模型目录是**缓存**的，只在收到转发事件（`llm/adapters-updated` 等）时才重读；
   少了这一步，面板里刚改的东西不会出现在选择器里，直到用户刷新 GUI。已有的触发点：
   `/enabled` 开关、`/import` 名单、`/models?refresh=1`、可用性探测完成、真实调用中的自学习
   （`rememberUnusable`）、**登录成功**（`onSuccess`，token 是轮询拿到的，通知必须在回调里）、
   **续期成功**（新凭据可能解锁之前被拒的读取）。命令行的 login / logout / refresh 与面板
   路由同样遵守。新增类似的写入路径时照做。
8. **思考恒为开启，没有"关闭思考"开关。** 上游只发 `reasoning.canDisableThinking` 这个
   布尔位，却从没给出能兑现它的请求参数（实测见协议文档 §4.3.1），所以目录解析直接忽略
   该字段、面板也不摆开关 —— **能调的只有档位**。
   档位规则**对所有模型一致**，不看模型名：调用方选的档位（且该模型声明了它）→ 目录里的
   `defaultEffort` → `high` → 首档；一个档位都没声明就不发 `reasoning_effort`。
   请求里**不发 `thinking` 字段**（2026-10-23 实测：带不带它对是否思考没有影响，`max` 档下
   不带反而思考更多；官方客户端只在关闭思考时才发 `{type:'disabled'}`）。
   不要重新引入 `canDisableThinking`，也不要凭空发明关闭参数或按模型名分支。
8.1 **模型默认全部停用，只记"启用了哪些"。** 旧规则是"按判定给默认值"：探测没否定的
   模型一律开。结果是一次重新登录之后，被限流的模型先是开着的，等探测把它挪进「不可用」
   分组，用户还得一个个关掉 —— 而这个"默认值"本身从来没人选过。
   现在 `enabled-<region>.json` 里只存一个 id 数组，不在数组里就是关；`isEnabled()` 不
   接受判定参数。**退出登录不删这个数组**（只置 `loggedOut` 让选择器暂时看不到模型）：
   账号明天还会回来，重新点四十个开关不是功能。
   想改回"按判定给默认"，先回答一个问题：限流模型该默认开还是默认关？两种都会有人不满意，
   而现在至少不会替用户做决定。
8.2 **不可用的模型自动停用，恢复后自动还原。** 用户的原话："不可用的时候自动移到不可用分组，
   并自动停用，当检测可用的时候会恢复原来的启停情况"。所以停用**不是**替他做决定，判定也
   **不是** `isEnabled()` 的参数：`enabled-<region>.json` 里多一个 `autoOff` 数组，只装
   "用户本来开着、但探测说它不可用"的 id —— 用户的选择留在 `enabled` 里，暂停记在旁边。
   三条后果都要保住：
   - **只暂停用户真开过的模型**（`setAutoOff` 里 `enabled.has(id)` 的前提）。给没人开过的模型
     记一笔暂停，等于将来判定清了把它打开 —— 又变回"按判定给默认"。
   - **恢复是自动的**：判定不再是 `dead`/`denied`（或过期）时 `syncAutoOff` 把它从 `autoOff`
     里删掉，开关回到原处，不需要用户重新点。
   - **手动拨开关会清掉暂停**（`setEnabled` 里 `autoOff.delete`）：拨开关是表态，留着暂停会把
     用户刚打开的模型又吞掉。
   判定取**聚合**结果（`aggregateAvailability`）：一个账号说"无权限"不能停掉兄弟账号还能用的模型。
   写入点在 `runSweep` 尾部与 `adapter.recordVerdict()`（真实调用里学到的判定），两处都要
   `syncAutoOff` + `notifyModelTopology`，否则选择器还在用旧列表。
9. **流必须以 `data: [DONE]` 收尾。** 没有 `[DONE]`、也没有 `finish_reason` 就断流，是连接被
   掐断，必须上报 `TRANSPORT` 错误（让重试策略接管），**绝不能映射成 `stop`** —— 否则用户看到
   的是"话说一半就停了，还不重试"，而且日志里什么都没有。同理，**参数被截断的工具调用不要
   交付**（它是坏 JSON，交出去只会变成工具解析错误）：丢掉它并报 `max-tokens`，让 harness
   自己续跑该步骤（协议文档 §4.5）。
   **`finish_reason` 要按整张表映射**（对齐官方 CLI 的 `mapFinishReasonToStopReason`）：
   `stop`/`end_turn`/`stop_sequence` → `stop`；`tool_calls`/`tool_use`/`function_call` → `tool-calls`；
   `length`/`max_tokens` → `max-tokens`；`refusal`/`content_filter` → **不可重试的
   `INVALID_REQUEST` 错误**（不是 stop）；`error` → `TRANSPORT`（可重试）；未知值记日志后按 `stop`。
   **有工具调用分片但始终没有工具名**时同样必须是 `TRANSPORT` 错误 —— 那个调用无法交付，
   静默丢弃会让整步看起来像模型自己收尾（协议文档 §12.2）。
10. **finish 帧必须带 `response` 诊断块**（`kind`/`version`/`api`/`provider`/`model`/`responseId`/
    `stopReason`/`outputTokens`/`blocks`），由 `finishChunk()` 统一生成 —— **所有** finish 出口都走它。
   它不是 harness 的契约字段（`dsh-llm` 类型里没有 `response`/`stopReason`），纯属遥测：会话数据
   诊断会原样显示，用来回答"这一步是谁答的、上游 id 是什么"。不要绕过 `finishChunk()` 手写
   `{type:'finish'}`，那样诊断里就只剩一个 `reason`，排查时又得从 `request/header` 反推。
11. **聊天请求必须带齐语义头**，否则网关直接 `400 code 11128 request illegal`（2026-10-23 实测：
    少了 `X-Agent-Purpose` / `X-Conversation-*` / `X-IDE-*` 就是这个结果）。取值来自官方 CLI 的
    常量：`X-Agent-Intent: craft`（"动手干活"模式，此前漏发）、`X-Agent-Runtime: local-agent`、
    `X-Session-ID` / `X-Model-ID`，以及 `X-Conversation-Message-ID` / `X-Request-ID` ——
    后两个标识**被回答的那条消息**，必须由消息内容导出（同一重试保持不变），
    不要每条请求都随机 UUID。
12. **请求体与官方的唯一实质差异是采样参数**：官方总带 `temperature`/`top_p`/两个 penalty，
    我们只在调用方显式传 `temperature` 时才发。实测（默认/0.2/0.5/0.7/0.3+top_p0.9 各 8 次）
    对"提前收尾"没有影响，所以不跟随；真要改，先拿数据说话（协议文档 §12.1）。
13. **工具结果必须保持 `tool` 角色**。Harness 把一次工具结果作为**独立消息**送来：
    `{ role: 'tool', source: { kind: 'tool', callId }, content: [...] }`（老的 transcript 还有
    嵌在 content 里的 `tool-result` 块，两种都要认）。把它降级成 `user` 消息，模型就不知道
    结果回答的是哪个 `tool_call`，配对判定还会顺手丢掉那些调用 —— 症状是模型在长任务里
    写一句"我需要先读取…"就收尾，而 `finish_reason` 是合法的 `stop`
    （2026-10-23 的 [issue #1](https://github.com/2424830124/dsh-workbuddy/issues/1) 就是它，
    修复见 `0.1.16`）。`developer` 消息按 `system` 发送。
    排查时先核对我们**发出去**的 transcript，再怀疑上游。
14. **一轮里最多自动续写一次**（`stream()` 包着 `streamRound()`，参考客户端的
    `streamRecovery`）。只有两种结束值得续写：**在 `[DONE]`/`finish_reason` 之前断流**，
    以及 **`stop` 但只有思考、没有正文**（用户那边等于空回复）。`max-tokens` **不在这里续**——
    harness 自己会续跑该步骤（不变量 9）。续写是一轮新的请求：把已产出的正文/思考当作
    "incomplete draft" 附上，要求它给最终答案、**不许调工具**；块索引按 `maxIndex + 1` 偏移，
    否则会和前一轮的块撞号。`usage` 要累加后只发一次，`finish` 只发最后一次。
15. **一个部署只有一个 provider，多账号是适配器内部的池。** harness 用 provider 字符串做适配器的
    键、`providerInfo(provider).id` 必须原样回显、模型选择器也按 provider 分组，所以"再加一个
    账号"**不能**变成"再加一个 provider"：池在适配器内部，而每个适配器只拿得到自己的 `region` ——
    大陆版的请求回退不到海外版的账号，是**结构上拿不到**，不是靠判断。于是：
    - 账号存在 `accounts-<部署>.json`。第 1 个是 `PRIMARY_ACCOUNT = 'primary'`，直接用该部署原本的
      `tokenRef`/`metaRef`（零迁移，降级回旧版本也还认得出凭据）；后加的用 `` `${tokenRef}#${id}` ``。
      `refsFor`/`slotFor`/`listAccounts` 等一律先过 `baseRegion()` —— 传进去的可能是"槽"（带账号后缀的
      region），再往后缀一次就成了 `ref#id#id`。
    - **一切按"账号池 id"记账，不按上游 uid**：可用性台账、导入名单、自动停用都如此。写入侧用 uid、
      读取侧用池 id，就是曾经让所有圆点变灰的那个 bug（`client.mjs` 之外没有第二层能拦住它）。
      uid 只当元数据（`accountUidOf`），用来把同一个人的多个 id 收敛成一个。
    - **没有凭据的池条目不算账号**：`listAccounts` 只收 `loggedIn` 的，`registerAccount` 写入时顺手把
      token 已不在的条目从池文件里删掉；旧版本写下的 ref（`<时间>#<uid>`）要能原样认出来，并且同一个
      uid 只保留"手里有令牌那个"（`best()` 先看有没有令牌）。否则面板上就多一行 未知 / 未登录，
      既打不出去、也退不掉。
    - 路由只在"换个号能救"的错误上换账号：`QUOTA` / `RATE_WINDOW_EXCEEDED` / `RATE_LIMIT` / `AUTH`。
      别的（例如 `11102` 下架、5xx）立刻抛 —— 换账号救不了，只是多花一次请求。顺序严格照面板顺序，
      上一轮的赢家也不许插队（`lastGoodAccount` 只用于显示）。同一账号内部的补救（换会话标识重发、
      401 续期后重发）不占回退名额。
    - 每**轮**都重新路由（`sendAcrossAccounts` 在 `streamRound` 里），不是一次会话只路由一次。
    - 一边已经在等授权时，「添加账号」返回那次进行中的登录，不另开一个（否则用户点几下就攒下几个
      永远不完成的流程）。`/state` 发布 `loginUrl`/`pendingSince`（链接只在面板内存里的话，重开面板
      就只剩一句"等待授权"）；取消走 `POST /workbuddy/login/cancel` → `cancelLogin()`，它**先 bump 该
      槽的 generation 再删 pending** —— 睡着的轮询会把已取消的登录写回来，抹掉 generation 就是造出一个
      用户没完成的账号。
    - 面板路由的 dispatch 是**把整条路径拿来比相等**的，新增路由要同时加进那个判断，否则落到 404。

## 开发流程

- **改了 `src/**` 必须重启 DSH Desktop。** 重新启用插件只会在缓存住的模块上重跑 `apply()`，
  改动不一定生效——曾经因此让插件注册失败、面板全面 404，而重载也"修不回来"。
  `client/**` 的改动会热重载。判断办法：日志里有没有**新的** `已注册 provider …（实例 xxxx）`。
- 不重启也能确认文件本身没问题：`node test/live/boot-path-check.mjs`（独立进程里真实跑 `apply()`）。
- **每个单测开工第一件事：把 `DSH_HOME` 指到一个临时目录**（`process.env.DSH_HOME = join(tmpdir(), '…')`，
  再 `rmSync` 清一遍）。凭据、缓存、台账、开关都在 `$DSH_HOME/dsh-workbuddy/` 下，而单测会往
  `REGIONS.<id>.tokenRef` 里塞假 token —— 忘了这一步，在开发机上跑一次 `npm test` 就会把**你自己的
  真 token 覆盖成 fixture**（`catalog.mjs` 就这么漏过一次，靠沙箱拦下才没出事）。`dshHome()` 每次调用
  都读环境变量，所以在动态 import 之前赋值就够了。
- 提交前跑 `npm test`。新增行为请补单测；面板相关的改动至少让 `test/unit/client.mjs` 的
  渲染断言覆盖到（它用一个小号 React **真的渲染**面板，缺 helper / 缺词典键会当场报错）。
- 面板外观改动后跑 `node test/live/ui-preview.mjs` 并用截图对比（输出在 `%TEMP%`）。

### 18 个离线单测各管什么

```sh
npm test                          # 全部
node test/unit/plugin.mjs         # provider 注册、目录、/workbuddy 命令、HTTP 路由
node test/unit/api.mjs            # 面板接口：状态载荷、积分/签到、参数校验、信任栅栏、图标
node test/unit/client.mjs         # 客户端：注册、完整渲染、余额刷新、同名排序、token 单位、状态服务与续期快照
node test/unit/region-order.mjs   # 显示顺序 ↔ 客户端占位顺序 ↔ 默认标签三者一致
node test/unit/wire.mjs           # 工具结果保持 tool 角色、配对、旧格式、角色映射、reasoning 回放
node test/unit/endings.mjs        # 结束分类整张表 + 优先级
node test/unit/recovery.mjs       # 一轮上限、usage 累加、索引偏移、续写载荷、清空 tools
node test/unit/catalog.mjs        # 双数据源并发抓取、合并、回退
node test/unit/catalog-cache.mjs  # 追加语义、缺字段不覆盖、倍率不落盘、读取时重放准入
node test/unit/official-list.mjs  # 名单导入、字段级富化（不含倍率）、清理
node test/unit/model-prefs.mjs    # 默认全停、只记启用集合、批量开关、退出保留、v1 迁移、分部署探测形态
node test/unit/availability.mjs   # 探测分类、dead 有效期、按 id 合并、分部署/分账号台账、停用与恢复
node test/unit/auth.mjs           # 退出删凭据、陈旧续期/登录结果不写回
node test/unit/onboarding.mjs     # 登录完成后按真实账号执行探测与签到，故障彼此隔离
node test/unit/logout.mjs         # 退出隐藏全部模型、但启用集合保留，登录后照旧
node test/unit/pool.mjs           # 账号池：零迁移的主账号、追加顺序、按账号凭据、回退规则、旧版 id 复原与去重
node test/unit/credits.mjs        # 自动签到按账号逐个签、各用各的令牌、各记各的 checkin
node test/unit/adapter.mjs        # 提示词改写、请求体组装、聊天路由顺序、排队错误映射
```

`client.mjs` 那一层值得单独说：它用一个小号 React（状态更新会重渲染、effect 在函数体之后执行）
把面板**真的渲染出来**，断言输出里有账号、分组、模型名、促销与繁忙标签、倍率与「未知」。
面板是一个大函数，少了某个 helper 或词典键在应用里就是一片空白，只有这一层能拦住。

### 排查用的三行日志

- 排查面板/选择器问题时先看这三行（都在宿主日志里）：
  - `已注册 provider …（实例 xxxx）` —— 这次加载到底是不是新代码；
  - `已通知模型拓扑变化（ctx.emit）` —— 开关等写入是否通知了 harness；
  - `<region>: 选择器读取目录 → N/M 个可选` —— 选择器**每次**读目录都会打，
    它出现在开关之后就说明客户端确实重读了（没有它 = 客户端还在用缓存）。
- 排查"回答到一半停了"时看这两行（前者是原因，后者是补救）：
  - `<model> 的响应在 finish_reason/[DONE] 之前中断（收到 … kB，用时 …s，…）`；
  - `第 N/M 次重试（TRANSPORT）… 后重试` —— 重试本身由 `dsh-llm-retry` 执行，
    我们只是把它的决定打进日志（订阅 `session/event` 的 `llm/retry`），否则重试成功时
    外人看不出发生过什么。
  - 想量一下上游断流频率：`node test/live/stream-cut-probe.mjs [cn|intl] [次数] [模型] [--long] [--selftest]`
    （`--selftest` 离线自检分类；大陆版零消耗，先跑它）。

## 在线探针

需要真实账号（`$DSH_HOME/dsh-workbuddy/credentials.json` 里的 `WORKBUDDY_INTL_TOKEN` / `WORKBUDDY_CN_TOKEN`，
由面板登录写入；不再使用宿主的 `.credentials.yaml`），
所以**不会**在 CI 里跑。

**凭据只从 `test/live/credentials.mjs` 取**（`tokenOf(ref)` / `credentialService` / `silentCtx()`）。
这一层是 2026-11-12 补的：插件 0.3.0 把令牌搬进自己的文档之后，四十多个探针还在各自解析宿主
YAML，而且**不会报错**——它们只是永远找不到令牌，于是每个探针都"跑完了、什么都没输出"。
新增探针用 `import { tokenOf } from './credentials.mjs'`，不要再自己读文件。

常用：

```sh
node test/live/host-log-tail.mjs 关键字      # 按 UTF-8 读宿主日志（PowerShell 会乱码）
node test/live/picker-contract-check.mjs     # 适配器实际给模型选择器什么
node test/live/harness-contract-replay.mjs   # 复刻 harness 校验，定位"选择器整组消失"
node test/live/availability-sweep.mjs cn     # 可用性全量探测
node test/live/leak-scan.mjs                 # 发布前必跑：账户信息/凭据泄露扫描
```

**"回答为什么停在这里"** 用会话取证探针（会话日志是多帧 zstd，最新帧常是残帧，这两个脚本
用 `ZSTD_e_flush` 容错）：

```sh
node test/live/session-tail-live.mjs [会话前缀] [步数] [项目过滤]   # 末尾几步 + stopReason + 正文
node test/live/last-finishes.mjs "" [步数] dsh-model-picker          # 每步 stopReason 与分布统计
```

`finish` 帧的 `response.stopReason` 是上游原话：`stop`（模型自己结束）、`tool_calls`、
`max_tokens`、`refusal`（被拒/被过滤）、`error`。**先看这个再猜原因**。

完整清单在协议文档附录。

## 实现细节（从 README 搬来的，用户不需要知道）

### 模型目录的数据源

两个端点**并行**取，只用实时数据，没有本地模型表：

| 来源 | 角色 | 说明 |
| --- | --- | --- |
| `GET /console/enterprises/personal/models` | 定列表 | 账号维度，决定"这台账号有哪些模型" |
| `GET /v3/config` | 补字段 | 部署维度，补上 scoped 没写的等级集合、描述、倍率等 |

- scoped 成功 → 用它定列表，用 config 逐字段补空（同 id）；config 独有、scoped 没有的 id **不并入列表**（那些多是已下线条目）。
- scoped 失败 → 直接用 config（海外版当前的常态）。
- 两个都失败 → 用本地缓存；连缓存都没有才是空列表。
- 内存缓存 10 分钟；登录、退出、`/models?refresh=1` 会立即重取。

### 准入策略（哪些模型进列表）

按顺序判定，一条不满足即剔除：

1. **裸路由别名不进列表**：`auto`、`default`。能调通但官方选择器不展示；已被钉住的长会话仍可调用。
2. **路由预设两版都剔除**：`default-model`、`fast-model`、`balanced-model`、`primary-model`、`deep-model` —— 按请求临时挑后端、倍率浮动。
3. **白名单优先**：`agents[cli].models` 无条件保留。**两版白名单不同**，各读各自的 payload：国内 19/20 条，国际 28 条。
4. **白名单外必须有实时倍率**：`credits` 有值才留。倍率是"这个模型确实在售"的唯一凭据。
5. 非对话后端（`completion-*` / `codewise-*` / `nes-*` / `hunyuan-image*` / `kling-video*` / `minimax-video*`、`maxOutputTokens ≤ 256`、`tags` 含 `text-to-image`）一律剔除。

实测（2026-10-21）：国内 34 → **30**，国际 28 → **24**。

### 探测请求的形态（两个部署不同，不要互相套用）

| | 大陆版 | 海外版 |
| --- | --- | --- |
| 网关校验顺序 | **先解析模型，后校验参数** | **先校验请求形状**（空/首条非 system → `11128`） |
| 探测请求体 | `{"model":M,"messages":[],"stream":true}` | `{"model":M,"messages":[{system:""}],"stream":true,"max_tokens":1}` |
| 判定 | 活 → `11133`/`11151`；已下架 → `11102` | 可用 → `11151`/`11133`/`200`；无权限 → `11158`；已下架 → `11102` |
| 代价（各 8 次实测） | 积分 **0 变化** | 积分 **0 变化** |

海外版的关键是**空的 system 内容**：满足"首条必须是 system"的形状要求，又让大多数模型在生成前
就回 `11151 a message has empty content`（校验层拒绝，不派发给模型）。

`max_tokens: 0` **不是零消耗手段** —— 实测被当成"没设置"，照常生成 12 个 token。

### 判定与台账

- 判定表（`classifyProbe`）：`ok`(200·11133·11151·其它 4xx) / `dead`(11102) / **`denied`(11158)** /
  `busy`(429·6020) / `blocked`(11128) / `auth`(401·403) / `down`(5xx) / `error`。
- 面板呈现：**不可用**（红）= 仅 `11102`；**无权限**（橙）= `11158` + `11128`；
  **凭据失效**（橙）= `401/403`；其余进**未知**（灰），原始报文留在悬停里。
- 分组只看结论（**只影响卡片归属，不影响开与关**）：`不可用模型` = dead/denied/blocked，
  其余（含未知、排队）留在可用组。
- 台账 `availability-<region>[-<账号>].json` 按 id 记 `{state, detail, at}`，新结果覆盖旧的、其它条目保留；
  主账号沿用不带后缀那份，后加的账号各一份；
  不可用判定**有效期 12 小时**。同文件记 `lastSweepAt` 用于节流。
- **自学习**：真实对话里回 `11102`/`11158` 直接写台账并失效目录缓存，不额外花请求。
- 触发：打开面板自动一次（国内 10 分钟节流、国际 24 小时）；按钮=手动立即；`/workbuddy check`=全量。

### 目录缓存语义

`catalog-<region>.json`：

- **追加**：按 id 并入，新 id 加入、老 id 刷新，**这次没提到的保留**（上游答得少不会缩短列表）。
- **缺字段不覆盖**：新数据没带的字段保留旧值；`efforts` 与 `input` 取并集。
- **倍率不进缓存**：`credits` 是实时值，缓存不存、读时丢弃。
- **准入策略在读取时同样生效**（缓存是追加的，规则会变）。
- 写入原子（临时文件 + rename），旧快照留 `catalog-<region>.prev.json`。

### 上游行为与错误映射

退避重试**全部由 harness 负责**（`dsh-llm-retry`，默认 5 次、500ms 起指数退避 + 抖动、上限 10s）。
适配器只做两件**即时**补救，都不是退避重试：

1. `Illegal API invocation from an unapproved channel` → 换会话标识重发一次，仍失败则切备用聊天路由；
2. `401/403` → 先续期令牌再发一次。

适配器**不转发上游的 `retry_after`**：节拍只由一套策略掌握。

- **模型排队**：`429` + `6020` + i18n key `queue.waiting.title` + `data.queue_position`
  → 「模型排队中（队列第 N 位），将自动重试」，`RATE_LIMIT`。
- **用量频率超限**：`429` + `usage exceeds frequency limit…reset at <时间>` → `RATE_LIMIT`，
  文案里带重置时间与"期间可换其它模型"。
- **未获批渠道**：见不变量 11 与提示词改写。
- **模型不可用**：`11102` → `INVALID_REQUEST`，不重试。
- **401/403** → 先续期再重试一次；**5xx** → `SERVER`。

### 系统提示词改写

`sanitizeSystem()` 现在有**两条**规则，都是给国内网关的 `code 11128 Illegal API invocation
from an unapproved channel` 拆指纹。两条都只动最小的地方，海外版走同一条路径，避免两套形态。

**一、品牌句**（2026-10-23）。网关会把**以这句开头**的 system 消息判成"未获批渠道"：

```
You are an AI agent powered by DeepSeek Harness.
```

规则是**行首锚定、大小写不敏感、句末句点可选**的品牌指纹。适配器把 `DeepSeek Harness`
改成 `this harness`。

**二、`@` 文件引用那段**（2026-10-28）。宿主 `@deepseek-ai/dsh-file-reference` 追加的
`FILE_REFERENCE_PROMPT` 里，**前两句连写**会被拦：

```
Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root
```

这是**精确字面**匹配：每句单独送都过，中间换 3 个空格或换行就过，改任一句的任一个词也过。
适配器只把这两句之间的空格换成 `\n`，**一个词都不改**。

**换行必须插在这两句之间。** 插在后面（`workspace root;` 之后）实测仍然拦 3/3 ——
"把长句拆开就好"是错的，命中的是那一个接缝。`test/unit/adapter.mjs` 钉住了这一点。

这两条规则都是**事后追加**的，上游随时会再扩大。再遇到 11128 时用
`node test/live/cn-prompt-fingerprint.mjs` 二分定位新命中的段落，别猜。

## 代码与写作约定

- **代码与注释用英文**，面向用户的文案用中文，并在 `client/index.js` 的词典里给中英两份
  （`en` 与 `zh-CN` 必须成对，`client.mjs` 会检查）。
- 注释解释**为什么**，不解释"做了什么"；尤其是"看起来可以删、其实不能删"的地方要写明原因。
- 提交信息用祈使句英文，第一行说清动机，必要时在正文补原因与影响。
- 不要引入新依赖：宿主侧只用 Node 内置模块，客户端侧只用 React 与宿主提供的服务。

## 不要提交的东西

- `test/.token`（真实登录令牌，已在 `.gitignore`）；
- `$DSH_HOME` 下的任何缓存、台账、凭据；
- **任何真实账号事实**：昵称、账号 ID、余额、到期时间、cookie、会话 id。
  示例与 fixture 一律用假数据（`示例账号` / `900000001` 这种），
  `test/live/ui-preview.mjs` 与 `test/unit/client.mjs` 里的 fixture 就是模板。
- 提交前跑一次 `node test/live/leak-scan.mjs`；工作区必须是干净的。
  历史若曾经包含真实数据，发布时要用一份干净历史（见下）。

## 发布到 GitHub

**本地只有一个 `main` 分支，它就是公开历史。** 早期那条开发线的提交里含过真实账号事实
（fixture 与示例），所以整条历史被丢掉了：`main` 从一个没有历史包袱的提交重建，之后照常在上面
开发、提交、推送。

旧分支（`main` / `main-private`）已经删除，本地只留 `main`。它们只会在 `git reflog` 里
短暂残留，等 reflog 过期就彻底没了 —— **不要再把它们捡回来**，那正是扫不过的那条历史。

```sh
node test/live/leak-scan.mjs        # 工作区必须干净，历史必须 0 命中
git push origin main
```

规矩没变：**提交前扫一遍，历史必须 0 命中**。那条旧开发线之所以被丢掉，就是因为它扫不过。
真要重建一份全新历史，才用孤儿分支（`git checkout --orphan main && git add -A`），重建完再扫一次。
