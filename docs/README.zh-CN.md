<p align="center"><img src="https://ctrlwhy.web.app/img/mark.png" width="84" alt=""></p>
<h1 align="center">Ctrl+Why</h1>
<p align="center"><b>给接口返回值用的 git blame。</b></p>
<p align="center"><a href="../README.md">English</a> · 简体中文</p>

![ctrlwhy blame "POST /orders"：返回的 JSON，每个字段旁边是提交、作者和时间](img/blame.png)

把你的 Node 应用收到的真实请求录一次。以后随时可以问：返回值里的这个字段来自哪个提交？改代码之后只要某个返回值变了，`ctrlwhy test` 就会失败，并告诉你是哪个提交、哪一行、当初为什么那样写。

不用启动数据库，不用 Docker，不用注册，不用改代码。在你自己的电脑上运行，支持 Windows、Mac 和 Linux。

## 先在小商店上试试

```bash
npx ctrlwhy demo
```

它会在临时目录里建一个小商店：15 个提交，5 个请求，都是连着 Postgres 时录下来的。其中一个提交改变了返回值。找到它不需要 Postgres。

## 用在你的应用上

```bash
npx ctrlwhy record npm start     # 正常使用你的应用，或者跑一遍 e2e 测试，然后按 Ctrl+C
npx ctrlwhy test                 # 以后随时运行，数据库可以关掉
```

![ctrlwhy test 找到改变返回值的提交和代码行](img/demo.gif)

`record` 把每个请求，以及回答它时 Postgres、Redis 和其他接口返回的内容，存成 `.ctrlwhy` 里一个个能直接阅读的 JSON 文件。把这个目录提交到 git。

`test` 启动你的应用，重新发送这些请求，用文件里的内容回答它的查询。如果返回值变了，它会接着找：

- **哪个提交**：在一份私有副本里运行旧的提交，每次把范围缩小一半
- **哪一行，精确到词**：把那次提交的改动一块块还原，直到旧的返回值回来
- **当初为什么那样写**：直接引用写下旧代码的提交或 PR 里的原话

改动是有意的？运行 `ctrlwhy accept --why "价格现在含税"`，保留新的返回值和原因。

也可以直接问：

```bash
npx ctrlwhy blame "POST /orders"         # 每个字段旁边都是它的提交
npx ctrlwhy why "POST /orders" total     # 是哪一行让 total 变成这个值，之前为什么不一样
```

## 支持

| | |
|---|---|
| **数据库** | PostgreSQL、MySQL、MariaDB、MongoDB（包括 `mongodb+srv`）、Redis、SQLite（0.7.1 起包括 `@libsql/client` 的本地文件），支持 TLS 连接 |
| **ORM** | Prisma 4、6、7，TypeORM，Sequelize，Drizzle，Knex，Mongoose |
| **框架** | Express、Fastify、NestJS、Next.js（`next start`，0.7.1 起也支持 `next dev`）、Hono、Koa |
| **Monorepo** | npm、pnpm、yarn workspaces 和 Turborepo（0.7.1 起） |
| **其他服务** | HTTP API（fetch、undici、axios、got、node:http）；0.7.1 起支持 HTTP/2 和 gRPC（`@grpc/grpc-js`），你的应用本身也可以是 gRPC 服务 |
| **Node** | 18 及以上，JavaScript 或 TypeScript。Node 26 的 `fetch` 走 HTTP/2，需要 0.7.1 |

暂不支持 WebSocket、Kafka，以及对其他服务的双向流式 gRPC 调用。只支持 Node：其他语言请用 [Keploy](https://github.com/keploy/keploy)。

## 注意

- 发给你应用的请求会原样保存，包括 cookie 和表单内容，数据库返回的行也一样。请连接开发数据库来录制。`.env` 或 shell 里的密码和密钥，以及发给其他服务的请求头，都不会写进文件。
- 旧的提交用现在的 `node_modules` 运行。启动不了的提交会跳过。
- 没有遥测。

更多内容见[英文 README](../README.md)和[工作原理](how-it-works.md)。

## 许可证

[MIT](../LICENSE)
