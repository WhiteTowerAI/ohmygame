<div align="center">

<a href="https://ohmygame.ai"><img src="docs/assets/banner.webp" alt="OhMyGame — AI로 게임을 만드는 오픈소스 스튜디오" width="100%" /></a>

<p><b>AI로 게임을 만드는 오픈소스 스튜디오.</b></p>

<p>
  <a href="https://github.com/WhiteTowerAI/ohmygame/releases"><img alt="릴리스" src="https://img.shields.io/github/v/release/WhiteTowerAI/ohmygame?include_prereleases&style=flat-square&label=release" /></a>
  <a href="LICENSE"><img alt="라이선스" src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" /></a>
  <a href="https://discord.gg/TkrgvGQ2Zc"><img alt="Discord" src="https://img.shields.io/badge/discord-join-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
</p>

<p><a href="https://trendshift.io/repositories/291307?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-291307" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/repositories/291307" alt="WhiteTowerAI%2Fohmygame | Trendshift" width="250" height="55"/></a></p>

<p><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | <a href="README.ja.md">日本語</a> | <b>한국어</b></p>

<p>
  <a href="https://ohmygame.ai">웹사이트</a> ·
  <a href="https://ohmygame.ai/docs/">문서</a> ·
  <a href="https://ohmygame.ai/community/">커뮤니티 게임</a> ·
  <a href="CHANGELOG.md">변경 기록</a>
</p>

<p><a href="https://ohmygame.ai"><img src="docs/assets/screenshot.webp" alt="OhMyGame: 왼쪽에서 에이전트와 대화하고, 오른쪽에서 에이전트가 만든 게임이 실행되는 화면" width="100%" /></a></p>

</div>

게임을 설명하면 에이전트가 설계하고, 아트를 만들고, 코드를 쓰고,
직접 플레이해 동작을 확인한 뒤, 누구나 열 수 있는 링크로 게시합니다.
기획 문서, 이미지, 영상, 3D, 오디오가 다섯 개의 앱에 흩어지는 대신
코드 옆 하나의 캔버스에 모입니다.

> [!NOTE]
> OhMyGame은 베타입니다. 거친 부분이 있을 수 있으니, 깨지는 게 있으면 알려주세요.

## 다운로드

| 플랫폼                          | 다운로드                                                    |
| ------------------------------- | ----------------------------------------------------------- |
| macOS (Apple silicon 및 Intel)  | [Mac용 OhMyGame](https://ohmygame.ai/download/mac)          |
| Windows (x64)                   | [Windows용 OhMyGame](https://ohmygame.ai/download/windows)  |

이전 빌드와 릴리스 노트는 [Releases](https://github.com/WhiteTowerAI/ohmygame/releases)에 있습니다.
Windows 빌드는 아직 코드 서명이 없어서 첫 설치 때 SmartScreen 경고가 뜰 수 있습니다.

macOS에서는 DMG를 열어 OhMyGame을 응용 프로그램 폴더나 쓰기 가능한 APFS
외장 드라이브로 드래그하세요(터미널에서 `omg`와 `ohmygame`을 연결하려면
**OhMyGame → Install omg Command…**를 선택하세요). Linux에서는, 또는 macOS
터미널에서는 아래 스크립트로도 설치할 수 있습니다(macOS에서는 앱이
`~/Applications`에 들어가고, Linux에서는 `omg open`으로 브라우저에서
OhMyGame을 엽니다):

```bash
curl -fsSL https://github.com/WhiteTowerAI/ohmygame/releases/latest/download/install.sh | sh
```

Windows에서는 PowerShell에서:
`irm https://github.com/WhiteTowerAI/ohmygame/releases/latest/download/install.ps1 | iex`.
이전 버전의 OhMyGame을 쓰고 계셨나요? 그 마지막 업데이트가 이 버전을 설치하고
프로젝트, 캔버스, 대화, 공유한 게임, 키와 설정을 가져옵니다. Windows에서는
그 뒤 스스로 제거됩니다. 기존 데이터 폴더는 그대로 남습니다.

OhMyGame에는 모델이 들어 있지 않습니다. 처음 실행할 때 제공업체나 이미 쓰고 있는
코딩 에이전트를 연결하세요: [첫 실행](https://ohmygame.ai/docs/first-run/).

## 기능

- **에이전트에게 게임 제작을 맡기세요.** 에이전트가 기획 문서를 쓰고, 코드를
  작성하고, 라이브 미리보기에서 게임을 실행한 뒤, 직접 플레이해 보고
  문제가 생기면 수정을 시도합니다.
- **모든 에셋을 하나의 캔버스에.** 이미지, 영상, 3D 모델, 애니메이션,
  음성, 효과음, 음악을 AI로 생성하고 하나의 캔버스에 정리해 두어
  게임에 바로 쓸 수 있습니다.
- **링크로 게시하세요.** 누구나 브라우저에서 플레이할 수 있고,
  [커뮤니티](https://ohmygame.ai/community/)에도 올라갑니다. 멀티플레이어
  게임의 방과 플레이어 로그인, 저장, 리더보드도 함께 제공됩니다.
- **플러그인으로 확장하세요.** 플러그인은 에이전트에게 새 스킬을 가르치고,
  새 도구를 주고, 앱에 패널과 에이전트, 모델 제공업체를 추가할 수 있습니다.
  공식 플러그인으로 Godot, Unity, Unreal Engine, Blender, Aseprite, Tiled,
  TapTap Maker가 있습니다. **Plugins**의 **Discover**에서 추가하거나
  `omg plugin add godot`으로 추가하세요. 또는
  [직접 만들 수도 있습니다](https://ohmygame.ai/docs/plugins/make/).
- **스킬을 추가하세요.** 스킬은 픽셀 스타일이나 타격감 같은 한 가지
  작업 방식을 에이전트에게 가르칩니다. **Skills**의 **Discover**에서, 또는
  GitHub, 폴더, ZIP에서 모든 프로젝트용이나 한 프로젝트용으로 설치하세요.
  잘 풀린 대화에서 스킬로 저장하고,
  [직접 게시할 수도 있습니다](https://ohmygame.ai/docs/skills/publish/).
- **쓰던 에이전트를 그대로 쓰세요.** 내장 Pi 에이전트에 본인의 모델
  제공업체 키를 연결해 실행하거나, Claude Code, Codex, Antigravity,
  OpenCode로 실행하세요. 실행당 크레딧은 없습니다. 반대 방향도 됩니다.
  본인의 에이전트에서 캔버스, 미디어 생성, 플레이테스트를 쓸 수 있습니다.
  Claude Code와 Codex는 `omg setup`, 그 외에는 `omg mcp`를 쓰세요.
  [모델](https://ohmygame.ai/docs/models/) ·
  [에이전트](docs/engine.md#chats-and-agents)
- **어디서든 사용하세요.** 로컬 엔진 하나가 모든 것을 실행하고, 데스크톱
  앱, 브라우저, `omg` 명령줄, 같은 Wi-Fi의 휴대폰이 모두 동등한
  진입점입니다. 사람이 할 수 있는 일은 에이전트도 할 수 있습니다.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/engine-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/engine-light.svg" />
    <img alt="OhMyGame의 구조: 내 컴퓨터의 엔진 하나에 데스크톱 앱, 브라우저, omg 명령줄, 휴대폰, 본인의 에이전트가 모두 접속하고, 그 엔진이 코딩 에이전트, 플러그인, 스킬, 게임 SDK를 실행합니다" src="docs/assets/engine-light.svg" width="100%" />
  </picture>
</p>

## 만들 수 있는 것

저희 팀이 OhMyGame으로 만든 게임 세 가지입니다:

<table>
  <tr>
    <td width="33%"><img src="docs/assets/showcase/interactive-film.webp" alt="OhMyGame으로 만든 인터랙티브 필름" width="100%" /></td>
    <td width="33%"><img src="docs/assets/showcase/island-builder.webp" alt="OhMyGame으로 만든 섬 건설 게임" width="100%" /></td>
    <td width="33%"><img src="docs/assets/showcase/deckbuilding-roguelike.webp" alt="OhMyGame으로 만든 덱빌딩 로그라이크" width="100%" /></td>
  </tr>
  <tr>
    <td align="center">인터랙티브 필름</td>
    <td align="center">섬 건설 게임</td>
    <td align="center">덱빌딩 로그라이크</td>
  </tr>
</table>

**웹 게임**(Phaser, Three.js, React Three Fiber)이 시작하기 가장 좋습니다.
**일반 게임**은 어떤 엔진이나 스택으로도 만들 수 있습니다.
웹 게임은 **멀티플레이어**도 됩니다. 보드·카드 게임부터 실시간 아레나까지,
서버를 따로 두지 않고 친구들과 온라인으로 플레이할 수 있습니다.
[멀티플레이어](sdk/multiplayer.md)를 보세요.
[다른 사람들이 만든 게임 플레이하기](https://ohmygame.ai/community/).

## 문서

OhMyGame 사용 가이드는 **[ohmygame.ai/docs](https://ohmygame.ai/docs/)**에 있습니다:
[설치](https://ohmygame.ai/docs/install/),
[첫 실행](https://ohmygame.ai/docs/first-run/),
[모델](https://ohmygame.ai/docs/models/),
[스킬](https://ohmygame.ai/docs/skills/),
[플러그인](https://ohmygame.ai/docs/plugins/).

기술 레퍼런스(영어)는 이 저장소의 [`docs/`](docs/)에 있습니다. 예를 들어
[엔진](docs/engine.md)(실행, 패키징, 에이전트, 프로토콜),
[결정 사항](docs/decisions.md), [게임 SDK](sdk/README.md),
[플러그인 규약](docs/plugins.md), [스킬](docs/skills.md) 등입니다.

## 소스에서 빌드

[Bun](https://bun.sh) 1.4.5 이상, Node.js 22.18 이상, Rust가 필요합니다.

```bash
git clone https://github.com/WhiteTowerAI/ohmygame.git
cd ohmygame
bun install --frozen-lockfile
bun run dev            # builds the CLI, starts the engine, opens the app with hot reload
bun run check          # typecheck, lint, and tests
```

패키징, 데스크톱 앱, 릴리스는 [엔진](docs/engine.md) 문서에 있고,
이 저장소에서 작업하는 방법은 [CONTRIBUTING.md](CONTRIBUTING.md)에 있습니다.

## 개인정보

프로젝트와 API 키는 내 컴퓨터에 남고, 프롬프트는 선택한 제공업체로
바로 갑니다. 계정은 게시할 때만 필요합니다. OhMyGame은 사용 데이터나
크래시 보고를 보내지 않습니다. `omg doctor --bundle report.zip`은 토큰과
키를 제거한 로그를 문제 보고용으로 묶어 줍니다.

## 기여

이슈와 풀 리퀘스트를 환영합니다. `dev`에서 브랜치를 만들고 `dev`를 대상으로
PR을 여세요. `main`에는 릴리스가 들어갑니다. [CONTRIBUTING.md](CONTRIBUTING.md)를
읽고, [`good first issue`](https://github.com/WhiteTowerAI/ohmygame/labels/good%20first%20issue)나
[`help wanted`](https://github.com/WhiteTowerAI/ohmygame/labels/help%20wanted)
이슈를 골라 보세요. 보안 문제는 [SECURITY.md](SECURITY.md)를 통해 비공개로
보고해 주세요.

## 커뮤니티

[Discord](https://discord.gg/TkrgvGQ2Zc) ·
[QQ 그룹 460706923](https://qun.qq.com/universal-share/share?ac=1&authKey=65LzSf96ttluVSAPzPKJvrsoQ0NSQHPJnhgJImnnqIik9uK64ljVd%2FzkRWb8Xanz&busi_data=eyJncm91cENvZGUiOiI0NjA3MDY5MjMiLCJ0b2tlbiI6InNUNWR3U05OeVlMZEVCK0YxNUNKckplazliYklGRnV6ZUZGM1NlV29vYVdKNGkrR2g2c28zNG1kdDFFcHllczMiLCJ1aW4iOiIyNDUxMjQwODEifQ%3D%3D&data=CQ5T4W2Ac1NWWg56dH_HQwixT7faVMm5Xq5kZsLgx9TDBGxeqs3mwXNLVUpO83oOUobc1qXBosRKYmWnziWboA&svctype=4&tempid=h5_group_info) ·
[Issues](https://github.com/WhiteTowerAI/ohmygame/issues)

## Star 기록

<a href="https://www.star-history.com/?repos=whitetowerai%2Fohmygame&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&legend=top-left" />
  </picture>
</a>

## 라이선스

[Apache-2.0](LICENSE). OhMyGame 이름과 로고는 라이선스에 포함되지 않습니다.
