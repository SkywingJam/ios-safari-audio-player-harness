# 播放器控制接口（测试用）

场景脚本通过这个接口操作播放器。播放器只负责按命令执行，**不汇报任何质量指标**：起播延迟、旧音频、断音、爆音、PEQ 生效时刻等，全部由裁判从录音里测量。

正式前端的播放器在测试构建里实现本接口即可，不需要额外的测试页面。现有原型页面没有这个接口，由 `pages/adapters/` 里的适配脚本补上，服务器在返回 HTML 时注入，原型文件本身不修改。

## 1. 页面需要提供的对象

```js
window.playerControl = {
  version: 1,
  capabilities: { peq: true, profiles: ['off', 'A', 'B'] },  // 不支持 PEQ 时 peq: false

  pageReady(): boolean,                 // 页面已可以接受 load（资源、按钮都已就绪）
  load(url, opts?): Promise<void> | void,  // 载入音源；opts.startAt 为起始位置（秒）
  play(): void | Promise,
  pause(): void,
  seek(seconds: number): void,
  setPeq(id: string): void,             // 'off' 为旁路；其他 id 见下文 PEQ 配置
  state(): { ready, paused, currentTime, duration }
};
```

### 每个方法的要求

| 方法 | 要求 |
|---|---|
| `pageReady()` | 同步返回。为 `true` 后，裁判才会发 `load`。 |
| `load(url)` | 开始载入。可以返回 Promise，但裁判不依赖它，而是轮询 `state().ready`，最多等 90 s。`load` 本身不能发出声音。 |
| `play()` | **在调用里同步发出播放请求**（例如 `el.play()`），不要先 `await` 别的东西，否则会丢掉用户手势，被 iOS 拒绝。调用时刻就是命令时刻，起播延迟从这里开始算。 |
| `pause()` | 同上，调用时刻就是命令时刻。淡出等处理都应算在命令之后。 |
| `seek(t)` | 播放中和暂停中都可能调用。连续多次调用时只有最后一次有效（相隔不到 1 s 的连续跳转按一组处理，只测最后一个目标；前面目标的声音如果被听到，算作旧音频）。 |
| `setPeq(id)` | 播放中或暂停中切换。id 对应的配置文本见下文。 |
| `state()` | 同步返回，不能有副作用。`ready` 表示可以立刻播放；`currentTime` 填写**界面和字幕使用的那个位置**，裁判会把它和实际听到的位置比较，得出字幕同步偏差。 |

抛出的异常会记录下来，这次运行判为无效。

### PEQ 配置

裁判使用 `lib/profiles.mjs` 里的配置，格式为 Equalizer APO 文本：

| id | 内容 |
|---|---|
| `off` | 旁路 |
| `A` | 原型默认测试配置（Preamp −4.2 dB，10 段） |
| `B` | 只有 Preamp −4.2 dB |

裁判根据 125 / 700 / 3450 / 6250 Hz 四个导频的电平识别当前生效的配置。如果以后要加新配置，它与已有配置在这四个频点上的均方根差要不小于 2 dB，否则运行判为无效（`peqSeparation`）。

## 2. 命令通道

页面需要加载 `pages/rph-common.js`（服务器或运行器会自动注入）。它提供：

- `window.__rph.run({seq, type, args})`：默认方式。裁判在一次 WebDriver execute script 调用里执行命令：先取页面时间（`performance.timeOrigin + performance.now()`），再调用 `playerControl[type](...args)`。会话打开 `webkit:alwaysAllowAutoplay`，代替用户手势。这种方式不需要 Safari 窗口在前台，夜里屏幕关闭时也能跑；iPhone 上点击不会完成，也只能用这种方式。
- `#rph-go` 按钮：`--commands click` 时使用。裁判先把命令写进 `window.__rph.next`，再用 WebDriver element click 点这个按钮，命令就在真实的用户手势里执行。用来检查起播是否依赖手势。这种方式要求 Safari 窗口在前台，并且没有人碰它（点击自动化窗口会弹出"停止自动化"的提示，后面的点击就都失效了）。
- `window.__rph.log`：每条命令的页面时间、返回时间和异常。

裁判会把页面时钟和本机时钟对齐，误差写进结果的 `alignment` 字段，不假设为零。

注意：默认的 execute 方式没有测到"必须在用户手势里起播"这一限制。实测原生 `<audio>` 在两种方式下行为不同：execute 方式下，暂停中跳转后恢复能准确落在目标上；点击方式下会晚约 168 ms。

## 3. 测试仓库外的页面（`--page`）

引擎页面不必放进 `harness/`，也不用改裁判代码：

```sh
# 本地文件：页面所在目录（或 --page-root 指定的目录）挂在 /ext/ 下，测试音在 /media/0
harness/verify --mac --page path/to/engine-test.html [--page-root path/to] [--name engine-d] [--repeat 3]

# 已经由别的服务器提供的页面：测试音以绝对 URL（带 CORS）作为 load() 的参数传入
harness/verify --mac --page http://127.0.0.1:5173/engine-test.html --name engine-d
```

- 页面只需要实现第 1 节的 `window.playerControl`。命令通道 `rph-common.js` 会由服务器注入（本地文件方式），或在页面加载后由运行器注入（URL 方式）；页面自己也引入的话，重复加载不会出问题。
- 能力声明：裁判读取 `playerControl.capabilities.peq`，为 `false` 时不跑 PEQ 步骤，PEQ 相关检查记为不适用。命令行 `--peq yes|no` 可以覆盖页面的声明。
- `load(url)` 会收到测试音地址：本地文件方式是 `/media/0`（同源），URL 方式是 `http://127.0.0.1:<端口>/media/0`。支持 Range 请求，也允许跨域读取。
- 本地文件方式下，页面能引用 `--page-root` 目录里的任何文件（模块、worker、wasm）。根目录之外的文件访问不到，所以根目录要选到能覆盖引擎源码的那一层。
- 结果和内置目标一样写进 `.runs/` 与 `runs.jsonl`，目标名取 `--name`，默认是 `ext-<文件名>`。
- `--mac` 和 `--device` 会先取得一把全机锁（`~/Library/Caches/player-harness/audio-run.lock`），保证两个检出不会同时录音。拿不到锁会等待；持有者进程已经不在时会自动回收。

## 3a. 锁屏测试用到的可选部分（`--device --lock-tab`）

- **播放列表**：页面提供 `playerControl.loadPlaylist(urls)`（返回 Promise，载入完成时 `state().ready` 为 true；之后 `play()` 从第一轨开始，曲终由页面自己切到下一轨），或者页面从自己的 URL 参数读列表（用 `--page-query 'k=v'` 把参数加到测试页地址上），二者任选其一。没有 `loadPlaylist` 时裁判照常 `load(第一轨)`。测试音：`/media/1` 为第一轨（默认 325 s，长度保证自动切轨落在 5 分钟连续播放之后约 20 s），`/media/2` 为第二轨（330 s 完整测试音）。
- **`state().track`**（可选）：当前曲目序号，从 0 开始；裁判每秒记录一次。
- **Media Session**：页面按常规调用 `navigator.mediaSession.setActionHandler(...)` 即可。裁判在页面脚本之前包住这个方法，只记录每个动作被调用的时刻和参数，不改变行为；`playbackState`、`metadata` 的赋值也会被记录。
- **ManagedMediaSource**：裁判同样在页面脚本之前包住构造函数，记录创建、`sourceopen` / `sourceended` / `sourceclose`、`startstreaming` / `endstreaming`。

## 4. 最小实现示例（原生 `<audio>`）

见 `pages/native.html`：

```js
let el = null;
window.playerControl = {
  version: 1, capabilities: { peq: false },
  pageReady: () => true,
  load(url) { el = new Audio(url); el.preload = 'auto'; el.load();
    return new Promise((ok) => el.addEventListener('canplaythrough', ok, { once: true })); },
  play() { return el.play(); },
  pause() { el.pause(); },
  seek(t) { el.currentTime = t; },
  setPeq() { throw new Error('PEQ not supported'); },
  state() { return { ready: el.readyState >= 3, paused: el.paused, currentTime: el.currentTime, duration: el.duration }; }
};
```

## 5. 正式前端接入时的建议

- 在测试构建里挂接口，生产构建不暴露。
- 接口直接调用播放器服务层的同一批方法，不要另写一条测试专用路径，否则测到的不是用户实际用的代码。
- `state().currentTime` 用和字幕、波形播放头相同的计算（包括输出延迟补偿），这样裁判测出的字幕同步偏差才有意义。
