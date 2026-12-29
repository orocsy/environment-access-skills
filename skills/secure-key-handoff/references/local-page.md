# 本机交接页

适用：拿着密钥的人就坐在运行 agent 的这台电脑前。对方在别的电脑上时用离线 HTML 包，不用这一页。

`scripts/handoff-page.mjs` 在 `127.0.0.1` 的随机端口开一页，地址带一次性口令。对方粘贴一次、勾选保存位置，程序先向对方平台验证，被接受后才保存。密钥不打印、不进参数、不进日志。

## 任务文件

不含秘密的 JSON，放在 Git 之外或项目自己的目录均可：

```json
{
  "title": "Example 模型密钥交接",
  "note": "给测试环境用。",
  "verify": {
    "url": "https://api.example.com/v1/chat/completions",
    "body": { "model": "demo-1", "messages": [{ "role": "user", "content": "ping" }], "max_tokens": 8 },
    "contains": "\"choices\""
  },
  "saveTo": [
    { "type": "json-file", "path": "~/.config/example/model.json", "field": "api_key", "values": { "base_url": "https://api.example.com/v1" } },
    { "type": "github-secret", "repo": "owner/name", "environment": "test", "name": "EXAMPLE_API_KEY", "off": true }
  ]
}
```

- `verify` 可省略。有 `body` 用 POST，没有用 GET；默认请求头 `Authorization: Bearer 密钥`，可用 `header`、`prefix` 改。用程序真正会发的那种请求来验证，只查列表接口可能漏掉套餐或模型权限问题。
- `saveTo` 的类型：`json-file`（`field`，另可带 `values`）、`env-file`（`name`）、`secret-file`（整个文件就是密钥）、`github-secret`（`repo`、`name`，可选 `environment`；用本机 `gh` 登录，密钥走标准输入）。
- `"off": true` 表示默认不勾选。
- 本机文件权限 0600，不能在 Git 目录里。已有文件会被更新：JSON 和 env 的其他内容保留，旧密钥被替换且不留备份。

## 运行

```sh
node scripts/handoff-page.mjs --job job.json --check true     # 只查登录和路径，不要密钥
node scripts/handoff-page.mjs --job job.json --minutes 720    # 开页面；--open true 用默认浏览器打开
```

在后台运行，把打印的地址开给对方。全部保存完成后程序自行退出（退出码 0），过期或试满 8 次退出码 5，据此继续下一步，不用让对方再来说一声。

- **要密钥之前就把所有需要的位置写全**，包括本机副本。GitHub 密钥只能写入、不能读回，漏写一处就要请对方再粘贴一次。
- 页面等待期间不要截图或读取那个标签页。
- 保存到 GitHub 不等于部署；部署按用户的另行指示进行。
- 改过脚本后用假服务和合成密钥在真实浏览器里走一遍。
