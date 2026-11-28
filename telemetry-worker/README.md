# 利用状況の受け口（telemetry-worker）

kintai-plus-mcp が 1 日に 1 回だけ送る匿名の利用状況を、Cloudflare Worker と D1 で受ける。**このディレクトリはまだデプロイしない。** npm パッケージにも入らない（`package.json` の `files` は `dist` だけ）。

保存するのは検証済みの JSON だけ。IP アドレス、リクエストヘッダ、トークン、企業 ID、従業員、勤怠、ツールの引数は保存しない。Workers Logs とトレースは、リクエストのメタデータに IP が含まれ得るため、`wrangler.toml` で無効にしている。

## 受け取る JSON

`POST /v1/ingest`

```json
{
  "installId": "11111111-1111-4111-8111-111111111111",
  "version": "1.2.3",
  "os": "linux",
  "arch": "x64",
  "nodeVersion": 22,
  "day": "2026-11-28",
  "tools": { "get_today_status": 2, "punch": 1 },
  "prompts": { "end_of_day": 1 },
  "resources": { "today": 3 }
}
```

未知の項目、許容しない OS / CPU、形の違う名前、大きすぎる本体は 400 か 413 で捨てる。同じ `installId` と `day` がもう一度来たら、その日の行と回数を置き換える。

## デプロイ

1. `cd telemetry-worker`
2. `npx wrangler login`
3. `npx wrangler d1 create kintai-plus-mcp-telemetry`
4. 表示された `database_id` を `wrangler.toml` の `00000000-0000-0000-0000-000000000000` と差し替える
5. `npx wrangler d1 execute kintai-plus-mcp-telemetry --remote --file=schema.sql`
6. `npx wrangler deploy`
7. 出た URL の末尾に `/v1/ingest` を付け、`src/telemetry.ts` の `TELEMETRY_URL_PLACEHOLDER` をその URL に差し替える。プレースホルダのままではクライアントは何も送らない

ローカルで試すときは `npx wrangler dev` を起動し、クライアントに `KINTAI_PLUS_TELEMETRY_URL=http://127.0.0.1:8787/v1/ingest` を渡す。

## クエリ

日次の起動数（daily active installs）:

```sql
SELECT day, COUNT(*) AS installs
FROM daily_installs
GROUP BY day
ORDER BY day DESC;
```

直近 7 日の起動数（weekly active installs。日をまたいだ同一インストールは 1 件）:

```sql
SELECT COUNT(DISTINCT install_id) AS weekly_active_installs
FROM daily_installs
WHERE day >= date('now', '-6 days');
```

ツールの利用回数:

```sql
SELECT name, SUM(count) AS calls
FROM daily_counts
WHERE kind = 'tool'
GROUP BY name
ORDER BY calls DESC;
```

直近 7 日に起動したインストールの、最後に見たバージョン:

```sql
SELECT version, COUNT(*) AS installs
FROM daily_installs AS latest
WHERE day >= date('now', '-6 days')
  AND day = (
    SELECT MAX(day)
    FROM daily_installs
    WHERE install_id = latest.install_id
  )
GROUP BY version
ORDER BY installs DESC;
```

`kind` を `prompt` または `resource` に替えると、プロンプトとリソースの回数も見られる。
