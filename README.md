# 시즈니 랜덤 채팅

로그인 없이 익명으로 쓰는 1:1 랜덤 채팅. 외부 패키지 없이 Node.js 18 이상만 있으면 돼요.

## 내 컴퓨터에서 실행
    node server.js
브라우저에서 http://localhost:3000 을 열어요. 탭을 두 개 열면 서로 연결돼요.

## 인터넷에 올리기 (Render 예시)
1. 이 폴더를 GitHub 저장소에 올려요.
2. render.com 에서 New > Web Service 로 저장소를 연결해요.
3. Build Command는 비워두고 Start Command는 `node server.js` 로 해요.
4. 배포가 끝나면 나오는 주소가 곧 사이트 링크예요. (Railway, Fly.io 등도 같은 방식)

## 참고
- 서버는 한 대에서 메모리로만 동작해요. 대화 내용은 어디에도 저장되지 않아요.
- 여러 대로 늘리면 서로 매칭되지 않으니 한 대로 운영하세요.
- 파일: server.js(서버), public/index.html(화면), public/font.woff(느좋체)
