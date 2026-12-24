<div align="center">

<a href="https://ohmygame.ai"><img src="docs/assets/banner.webp" alt="OhMyGame：AI でゲームを作るためのオープンソーススタジオ" width="100%" /></a>

<p><b>AI でゲームを作るためのオープンソーススタジオ。</b></p>

<p>
  <a href="https://github.com/WhiteTowerAI/ohmygame/releases"><img alt="リリース" src="https://img.shields.io/github/v/release/WhiteTowerAI/ohmygame?include_prereleases&style=flat-square&label=release" /></a>
  <a href="LICENSE"><img alt="ライセンス" src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" /></a>
  <a href="https://discord.gg/TkrgvGQ2Zc"><img alt="Discord" src="https://img.shields.io/badge/discord-join-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
</p>

<p><a href="https://trendshift.io/repositories/291307?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-291307" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/repositories/291307" alt="WhiteTowerAI%2Fohmygame | Trendshift" width="250" height="55"/></a></p>

<p><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | <b>日本語</b> | <a href="README.ko.md">한국어</a></p>

<p>
  <a href="https://ohmygame.ai">ウェブサイト</a> ·
  <a href="https://ohmygame.ai/docs/">ドキュメント</a> ·
  <a href="https://ohmygame.ai/community/">コミュニティのゲーム</a> ·
  <a href="CHANGELOG.md">変更履歴</a>
</p>

<p><a href="https://ohmygame.ai"><img src="docs/assets/screenshot.webp" alt="OhMyGame：左側でエージェントとチャットし、右側でエージェントが作ったゲームが動いている" width="100%" /></a></p>

</div>

作りたいゲームを説明すると、エージェントが企画書を書き、アートを作り、コードを書き、実際にプレイして動作を確かめ、誰でも開けるリンクとして公開します。企画書、画像、動画、3D、音声はコードと並んで 1 つのキャンバスに置かれるので、5 つのアプリを行き来する必要はありません。

> [!NOTE]
> OhMyGame は現在ベータ版です。粗い部分もあるので、不具合を見つけたらぜひ教えてください。

## ダウンロード

| プラットフォーム               | ダウンロード                                                 |
| ------------------------------ | ------------------------------------------------------------ |
| macOS（Apple シリコンと Intel） | [OhMyGame for Mac](https://ohmygame.ai/download/mac)         |
| Windows（x64）                 | [OhMyGame for Windows](https://ohmygame.ai/download/windows) |

過去のビルドとリリースノートは [Releases](https://github.com/WhiteTowerAI/ohmygame/releases) にあります。Windows 版はまだコード署名されていないため、初回インストール時に SmartScreen の警告が出ることがあります。

macOS では DMG を開き、OhMyGame を「アプリケーション」または書き込み可能な APFS 外付けドライブにドラッグします（ターミナルで使うには **OhMyGame → omg コマンドをインストール…** を選びます）。Linux や macOS のターミナルからインストールすることもできます（macOS では `~/Applications` にアプリが入り、Linux では `omg open` でブラウザに OhMyGame を開きます）：

```bash
curl -fsSL https://github.com/WhiteTowerAI/ohmygame/releases/latest/download/install.sh | sh
```

Windows では PowerShell で `irm https://github.com/WhiteTowerAI/ohmygame/releases/latest/download/install.ps1 | iex` を実行します。以前の OhMyGame を使っていた場合は、その最後のアップデートがこのアプリをインストールし、プロジェクト、キャンバス、チャット、公開したゲーム、キー、設定を移します。Windows では移したあと以前のアプリをアンインストールします。以前のアプリのデータフォルダはそのまま残ります。

OhMyGame にはモデルが同梱されていません。初回起動時に、モデルプロバイダーか、すでに使っているコーディングエージェントを接続してください：[初回起動](https://ohmygame.ai/docs/first-run/)。

## 機能

- **ゲーム作りはエージェントに任せる。** エージェントが企画書を書き、コードを書き、ライブプレビューでゲームを動かし、実際にプレイして、問題があれば修正を試みます。
- **すべてのアセットを 1 つのキャンバスに。** 画像、動画、3D モデル、アニメーション、ボイス、効果音、音楽を AI で生成し、1 つのキャンバスで整理して、そのままゲームで使えます。
- **リンクとして公開。** 誰でもブラウザでプレイでき、[コミュニティ](https://ohmygame.ai/community/)にも掲載されます。マルチプレイヤーゲームのルーム、プレイヤーのサインイン、セーブデータ、リーダーボードも一緒に公開されます。
- **プラグインで拡張。** プラグインは、エージェントに新しいスキルやツールを与え、アプリにパネル、エージェント、モデルプロバイダーを追加できます。公式プラグインは Godot、Unity、Unreal Engine、Blender、Aseprite、Tiled、TapTap Maker に対応していて、**Plugins** ページの **Discover** か `omg plugin add godot` で追加できます。[自分で作る](https://ohmygame.ai/docs/plugins/make/)こともできます。
- **Skill を追加。** Skill は、ピクセルアートの画風や打撃感など、エージェントに一種類の仕事を教えます。**Skills** ページの **Discover** から、または GitHub、フォルダー、ZIP から、すべてのプロジェクト用または一つのプロジェクト用にインストールできます。うまくいった会話を Skill として保存し、[自分の Skill を公開](https://ohmygame.ai/docs/skills/publish/)することもできます。
- **自分のエージェントを使う。** OhMyGame は内蔵の Pi エージェントに自分のモデルプロバイダーのキーを設定して動かすことも、Claude Code、Codex、Antigravity、OpenCode で動かすこともできます。実行ごとのクレジットはかかりません。逆方向にも使えます：自分のエージェントから OhMyGame のキャンバス、メディア生成、プレイテストを利用できます。Claude Code と Codex は `omg setup`、ほかのエージェントは `omg mcp` でつなぎます。[モデル](https://ohmygame.ai/docs/models/) · [エージェント](docs/engine.md#chats-and-agents)
- **どこからでも使える。** すべてはローカルの 1 つのエンジンが動かし、デスクトップアプリ、ブラウザ、`omg` コマンド、同じ Wi-Fi のスマートフォンが対等な入り口になります。あなたにできることは、エージェントにもできます。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/engine-dark.ja.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/engine-light.ja.svg" />
    <img alt="OhMyGame の構成：コンピューター上の 1 つのエンジンに、デスクトップアプリ、ブラウザ、omg コマンド、スマートフォン、自分のエージェントがつながり、エンジンがコーディングエージェント、プラグイン、Skill、ゲーム SDK を動かす" src="docs/assets/engine-light.ja.svg" width="100%" />
  </picture>
</p>

## 作れるもの

私たちのチームが OhMyGame で作った 3 つのゲーム：

<table>
  <tr>
    <td width="33%"><img src="docs/assets/showcase/interactive-film.webp" alt="OhMyGame で作ったインタラクティブ映画" width="100%" /></td>
    <td width="33%"><img src="docs/assets/showcase/island-builder.webp" alt="OhMyGame で作った島づくりゲーム" width="100%" /></td>
    <td width="33%"><img src="docs/assets/showcase/deckbuilding-roguelike.webp" alt="OhMyGame で作ったデッキ構築ローグライク" width="100%" /></td>
  </tr>
  <tr>
    <td align="center">インタラクティブ映画</td>
    <td align="center">島づくりゲーム</td>
    <td align="center">デッキ構築ローグライク</td>
  </tr>
</table>

**Web ゲーム**（Phaser、Three.js、React Three Fiber）は最初の一歩に最適です。**汎用ゲーム**はどんなエンジンや技術スタックでも使えます。Web ゲームは**マルチプレイヤー**にもでき、ボードゲームやカードゲームからリアルタイム対戦まで、自前のサーバーなしで友だちとオンラインで遊べます。詳しくは[マルチプレイヤー](sdk/multiplayer.md)を参照してください。[ほかの人が作ったゲームを遊ぶ](https://ohmygame.ai/community/)。

## ドキュメント

OhMyGame の使い方ガイドは **[ohmygame.ai/docs](https://ohmygame.ai/docs/)** にあります：[インストール](https://ohmygame.ai/docs/install/)、[初回起動](https://ohmygame.ai/docs/first-run/)、[モデル](https://ohmygame.ai/docs/models/)、[Skill](https://ohmygame.ai/docs/skills/)、[プラグイン](https://ohmygame.ai/docs/plugins/)。

技術リファレンス（英語）はこのリポジトリの [`docs/`](docs/) にあります。たとえば[エンジン](docs/engine.md)（実行、パッケージング、エージェント、プロトコル）、[決定事項](docs/decisions.md)、[ゲーム SDK](sdk/README.md)、[プラグイン仕様](docs/plugins.md)、[Skill](docs/skills.md) などです。

## ソースからビルド

[Bun](https://bun.sh) 1.4.5 以上、Node.js 22.18 以上、Rust が必要です。

```bash
git clone https://github.com/WhiteTowerAI/ohmygame.git
cd ohmygame
bun install --frozen-lockfile
bun run dev            # CLI をビルドし、エンジンを起動して、ホットリロード付きでアプリを開く
bun run check          # 型チェック、lint、テスト
```

パッケージング、デスクトップアプリ、リリースは[エンジン](docs/engine.md)を、このリポジトリでの作業方法は [CONTRIBUTING.md](CONTRIBUTING.md) を参照してください。

## プライバシー

プロジェクトと API キーは手元のマシンに残り、プロンプトは選択したプロバイダーへ直接送られます。アカウントが必要なのは公開するときだけです。OhMyGame は利用データやクラッシュレポートを送信しません。`omg doctor --bundle report.zip` は、トークンとキーを除いたログを問題報告用にまとめます。

## コントリビュート

Issue とプルリクエストを歓迎します。`dev` からブランチを切り、PR も `dev` に向けてください。`main` はリリース用です。[CONTRIBUTING.md](CONTRIBUTING.md) を読み、[`good first issue`](https://github.com/WhiteTowerAI/ohmygame/labels/good%20first%20issue) や [`help wanted`](https://github.com/WhiteTowerAI/ohmygame/labels/help%20wanted) の Issue から始めてみてください。セキュリティ上の問題は [SECURITY.md](SECURITY.md) に従って非公開で報告してください。

## コミュニティ

[Discord](https://discord.gg/TkrgvGQ2Zc) ·
[QQ グループ 460706923](https://qun.qq.com/universal-share/share?ac=1&authKey=65LzSf96ttluVSAPzPKJvrsoQ0NSQHPJnhgJImnnqIik9uK64ljVd%2FzkRWb8Xanz&busi_data=eyJncm91cENvZGUiOiI0NjA3MDY5MjMiLCJ0b2tlbiI6InNUNWR3U05OeVlMZEVCK0YxNUNKckplazliYklGRnV6ZUZGM1NlV29vYVdKNGkrR2g2c28zNG1kdDFFcHllczMiLCJ1aW4iOiIyNDUxMjQwODEifQ%3D%3D&data=CQ5T4W2Ac1NWWg56dH_HQwixT7faVMm5Xq5kZsLgx9TDBGxeqs3mwXNLVUpO83oOUobc1qXBosRKYmWnziWboA&svctype=4&tempid=h5_group_info) ·
[Issues](https://github.com/WhiteTowerAI/ohmygame/issues)

## Star 履歴

<a href="https://www.star-history.com/?repos=whitetowerai%2Fohmygame&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&legend=top-left" />
    <img alt="Star 履歴チャート" src="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&legend=top-left" />
  </picture>
</a>

## ライセンス

[Apache-2.0](LICENSE)。OhMyGame の名称とロゴはライセンスの対象外です。
