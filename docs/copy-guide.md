# Copy guide

Ratatosk's UI is written in Korean first. English lives in a dictionary keyed by the
Korean sentence (`t('커밋')`), and the app follows the OS language unless the user
picks one. A missing English entry falls back to Korean, so a gap never breaks a screen.

## Korean style

- 합니다체 for every UI string, the same as IWAE (`저장했습니다`, `확인하세요`). Never 해요체. Short, plain sentences. Say what happens, not how clever it is.
- Attach particles to Latin words, numbers and placeholders: `main으로`, `파일 3개를`, `{name}에서`. Never `main 으로`.
- One word per thing: **칸** = pane, **창** = app window, **화면** = screen. Versions are **버전**, never 판.
- No em-dash connectors, no stacked parentheses, no "(눌러서 … · …)" instruction tails.
- Tooltips: one short sentence or just the action name. Settings descriptions: two sentences at most.
- No translationese, no coined verbs, nothing that reads like an AI wrote it. No emoji.
- Errors say what happened and what to do: `서버에 연결하지 못했습니다. 주소와 포트를 확인하세요.` Keep git's own stderr available under a "자세히" toggle instead of pasting it into the sentence.

## Git glossary

Git commands are English proper nouns on buttons and in sentences. Git objects are Korean nouns.

| English | Ratatosk (Korean) | Notes |
|---|---|---|
| Fetch / Pull / Push | Fetch / Pull / Push | buttons and sentences: `Push했습니다` |
| Merge / Rebase / Cherry-pick | Merge / Rebase / Cherry-pick | |
| Bisect | Bisect | verdicts 좋음 / 나쁨 / 건너뛰기 |
| Stash (noun and verb), Pop | Stash, Pop | list header `Stash` |
| reflog | Reflog | view title; `Reflog 보기` |
| Amend | Amend | checkbox label |
| commit | 커밋 | verb: 커밋하기, button `커밋` |
| branch | 브랜치 | |
| tag | 태그 | |
| remote | 원격 | `원격 브랜치` |
| local | 로컬 | |
| this computer (the place) | 이 컴퓨터 | the connect screen's first entry and the label where a server name would be; not 로컬 PC |
| repository | 저장소 | |
| private / fork / archived (repository) | 비공개 / 포크 / 보관됨 | chips in the Clone dialog's repository list |
| working tree | 작업 폴더 | |
| working changes (WIP) | 작업 중인 변경 | graph top row: `작업 중` |
| stage / staged | 스테이징 / 스테이징됨 | button `스테이징`, `모두 스테이징` |
| unstage | 빼기 | button `빼기`, `모두 빼기` |
| unstaged | 스테이징 안 됨 | |
| untracked | 새 파일 | |
| discard changes | 변경 버리기 | always confirmed |
| hunk | 부분 | `이 부분 스테이징` |
| diff | 바뀐 내용 | panel title; `diff` is fine in code |
| conflict | 충돌 | |
| detached HEAD | 분리된 HEAD | |
| upstream | 추적 브랜치 | |
| ahead / behind | 올릴 커밋 / 받을 커밋 | badges show ↑n ↓n |
| host / server | 서버 | the SSH machine |
| connect / disconnect | 연결 / 연결 끊기 | |
| author | 작성자 | |
| SHA | SHA | |

## English style

Plain, short, sentence case. Same terms as git itself (stage, unstage, discard changes, working tree).
