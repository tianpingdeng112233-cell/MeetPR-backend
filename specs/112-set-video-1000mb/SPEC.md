# 112 — 训练视频单条放宽到 1000 MB（App spec 149）

学员 App 下一班包去掉「拍摄最多 2 分钟」，改成 30 分钟才自动停。现在训练视频单条上限 200 MB，按 App 直传允许的最高码率约 7 分钟就满，更长的会在 `POST /uploads/initiate` 被拒。T1，无迁移。

- **状态**：Confirmed（2027-01-01 David：「按 30 分钟」「后端单条放宽到 1000 MB」）。**先于 App 部署到国内生产**。
- **先读**：`specs/004-attachment-upload/SPEC.md`、`src/routes/uploads/schemas.ts`、`src/routes/uploads/index.ts`。

## 改什么

1. `KIND_LIMITS.set_video.maxSizeBytes` 从 200 MB 改为 1000 MB（`1000 * MB`，1,048,576,000 字节）。
2. `specs/004-attachment-upload/SPEC.md` 的上限表同步改 `set_video` 一行，并注明来自本 spec。`src/handlers/attachments.ts` 里「caps (<= 200 MB)」的注释改成现值。

为什么是 1000 MB：分片最多 200 个，App 常规分片 5 MB，刚好 1000 MB。30 分钟按最高码率约 820 MB，留有余量。

## 不做

- `onboarding_video`、`chat_video`、`onboarding_doc`、`chat_image` 的上限不动。
- 分片数上限（200）、分片链接有效期（1 小时）、播放链接有效期（15 分钟）、同时上传数（10）都不动。
- 不在服务端限制时长，不读视频内容。
- Global 环境的部署不在本 spec 内。

## 验收

- [ ] `set_video` 正好 1000 MB、200 片：201，返回 200 个分片链接。
- [ ] `set_video` 1000 MB 加 1 字节：400 `UPLOAD_TOO_LARGE`，`max_size_bytes` 为 1048576000。
- [ ] `onboarding_video`、`chat_video` 仍在 200 MB 加 1 字节时被拒。
- [ ] 旧版 App 的请求（200 MB 以内）行为不变。
- [ ] 超过 200 MB 的 `set_video` 走完 complete，登记大小与对象大小一致时转为 `ready`，列表接口返回的 `size_bytes` 是准确的数字。
- [ ] `npm test`、`npm run lint`、`npm run typecheck`、`npm run format:check` 全绿。

## 测试 seam

现有的 `tests/uploads-initiate.test.ts` 与 complete 的路由测试。不新增 seam。

## 上线顺序

本 spec 部署 staging、再部署国内生产，之后 App（spec 149）才能切包。顺序反了，超过约 7 分钟的视频会传不上去。回退镜像只影响还没开始上传的大视频。
