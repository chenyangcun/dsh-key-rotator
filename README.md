# dsh-key-rotator

DSH (DeepSeek Harness) 插件：Tavily + Firecrawl API Key 轮换网关，单端口双服务，为 modsearch 提供稳定的搜索 / 抓取引擎密钥池。

- **Tavily**：7+ 个 key 轮换，配额耗尽 / 限流自动切换并冷却
- **Firecrawl**：多个 key 轮换，同一模式
- 真实密钥只存在于本机私有密钥文件，**从不进入** modsearch 配置或本仓库

## 架构

```
modsearch (tavily engine)
   │  POST http://127.0.0.1:8787/tavily/search
   ▼
┌─────────────────────────────┐
│  dsh-key-rotator (8787)     │  ← 作为 dsh 插件运行在 Harness 进程内
│  ├─ /tavily/*    → api.tavily.com    (round-robin 7 keys)
│  └─ /firecrawl/* → api.firecrawl.dev (round-robin N keys)
└─────────────────────────────┘
```

插件随 dsh profile 启动，随插件 fiber 关闭——**无独立进程**。

## 路由

| 方法 | 路径 | 转发到 | 密钥池 |
| :-- | :-- | :-- | :-- |
| `POST` | `/tavily/search` | `https://api.tavily.com/search` | `~/.modsearch/tavily-keys.json` |
| `POST` | `/firecrawl/v2/scrape` | `https://api.firecrawl.dev/v2/scrape` | `~/.modsearch/firecrawl-keys.json` |
| `POST` | `/firecrawl/v2/search` | `https://api.firecrawl.dev/v2/search` | `~/.modsearch/firecrawl-keys.json` |
| `GET` | `/health` | — | 双服务状态（key 数 / 冷却数） |

## 安装

### 1. 复制插件到 dsh profile

将 `src/index.mjs` 复制到你的 dsh profile 目录（DSH Desktop 为 `~/Library/Application Support/dsh-desktop-dev/harness/profiles/web/`）：

```bash
cp src/index.mjs \
  "$HOME/Library/Application Support/dsh-desktop-dev/harness/profiles/web/tavily-rotator.mjs"
```

### 2. 在 profile 的 patch 层声明插件

编辑 `cordis.patch.yml`（同一目录），追加：

```yaml
- insert:
    - id: tavily-rotator
      name: ./tavily-rotator.mjs
      config:
        port: 8787
```

### 3. 重启 dsh

插件代码在 profile 启动时加载，修改后需**重启 DSH Desktop**（退出后重新打开）。

### 4. 准备密钥

| 服务 | 密钥文件 | 环境变量（可选） |
| :-- | :-- | :-- |
| Tavily | `~/.modsearch/tavily-keys.json` | `TAVILY_ROTATOR_KEYS="tvly-a,tvly-b"` |
| Firecrawl | `~/.modsearch/firecrawl-keys.json` | `FIRECRAWL_ROTATOR_KEYS="fc-a,fc-b"` |

密钥文件为 JSON 字符串数组，如：

```json
["tvly-xxxx", "tvly-yyyy"]
```

插件会**监听密钥文件的 mtime**，修改后自动重载，无需重启。

## modsearch 对接

```bash
# tavily
modsearch config set tavily.apiKey local-rotator
modsearch config set tavily.baseURL http://127.0.0.1:8787/tavily

# firecrawl
modsearch config set firecrawl.apiKey local-rotator
modsearch config set firecrawl.baseURL http://127.0.0.1:8787/firecrawl
```

`apiKey` 只需占位符（`local-rotator`）保证引擎可用性判断通过；真实密钥由 rotator 替换。

## 行为细节

- **轮换**：round-robin；命中配额 / 限流状态（401/402/403/429/432/433）后将该 key 冷却 5 分钟并切换到下一个
- **全部冷却**：交出最早恢复的 key（不拒绝请求）
- **非可重试错误**：原样透传，交给 modsearch 的引擎回退链处理
- **密钥热重载**：mtime 变化自动重读密钥文件
- **未知前缀**：返回 404 与可用前缀提示

## 开发

```bash
npm run lint:check          # 语法检查
npm run test:standalone     # 独立进程冒烟测试（不依赖 dsh）
```

`scripts/standalone-test.mjs` 用假 `ctx` 直接加载插件，在临时端口验证 health / 转发 / 404 行为，适合 CI。

## License

MIT
