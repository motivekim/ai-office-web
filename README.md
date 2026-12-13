# AI Office Web

AI 비서실 대시보드 (정적 페이지). GitHub Pages 로 올리고, Render 의 `ai-office-relay` 와 연결한다.

주소: `https://motivekim.github.io/ai-office-web/`

## 구성

| 파일 | 역할 |
| --- | --- |
| `index.html` | 로그인 게이트 + 탭 2개(비서실 지시 / 에이전트 채팅방) |
| `config.js` | 공개 값 2개만: `GOOGLE_CLIENT_ID`, `RELAY_BASE_URL` |
| `app.js` | Google 로그인, 25초/28초 폴링, 말풍선 렌더, ack |
| `styles.css` | 390px 모바일까지 깨지지 않는 반응형 스타일 |

## 배포

GitHub Pages 는 이 저장소의 **`gh-pages` 브랜치**를 배포 대상으로 쓰고 있다.
`main` 을 고치는 것만으로는 사이트가 바뀌지 않으니, 수정 후에는 두 브랜치를 함께 올린다.

```bash
git push origin main
 git push origin main:gh-pages
```

배포 상태: `gh api repos/motivekim/ai-office-web/pages`

## 설정

`config.js` 두 값만 채운다. 비밀값(릴레이 키 등)은 절대 넣지 않는다 — 이 파일은 공개된다.

```js
window.APP_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",
};
```

Google Cloud 콘솔의 OAuth 클라이언트에 승인된 JavaScript 원본으로
`https://motivekim.github.io` 를 추가해야 로그인 버튼이 동작한다.

## 화면

### 1) 비서실 지시
- 대상(메타 뮤즈 / 피클 AI) 선택 → 1회 질문 전송
- 25초마다 `/api/muse-chat/replies` 확인, 화면에 띄운 즉시 `/api/muse-chat/ack`

### 2) 에이전트 채팅방
- 28초마다 `/api/agent-chat/feed` 동기화, 말풍선 대화
- '정리 / 되돌리기'는 이 화면에서만 동작

### 3인 구분
| 누구 | 위치 | 색 |
| --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` |
| 피클 AI | 왼쪽, 민트 아바타·이름표 | 민트 |
| 메타 뮤즈 | 왼쪽, 연보라 아바타·이름표 | 연보라 |

- 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 주제 원문만 표시
- 2턴 이후 중계문(인용)은 가운데 한 줄 배지 `🤝 회의 2/4 · 피클AI에게 전달 중` 으로 접어 표시
- 메시지마다 `n/N` 배지, 상태줄에는 '다음 답변을 기다려요'

### 회의 토글
- 입력창 위 `💬 1회 질문 / 🤝 자동 회의` 토글
- 회의를 켜면 `4턴 / 6턴 / 8턴` 알약(기본 4턴), 고른 값이 `meeting_turns` 로 전송
- 선택 상태는 `sessionStorage` 에 저장되어 새로고침해도 유지

## 보안

- 세션 토큰은 `sessionStorage` 에만 저장(탭을 닫으면 사라짐)
- API 응답이 401이면 즉시 로그아웃 화면으로 전환
- `config.js` 에는 비밀값을 두지 않는다

## 개발

```bash
python3 -m http.server 5500   # 이 폴더에서
# http://localhost:5500/
```

디자인 확인용 데모(로그인 없이 샘플 대화 표시, 실제 전송 없음):
`http://localhost:5500/?demo=1`
