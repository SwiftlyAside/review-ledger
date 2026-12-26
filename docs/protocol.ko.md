# review-ledger 프로토콜

English: [protocol.md](./protocol.md)

## 1. 문제

한 방향 리뷰(diff → 지적 → 수정 → 새 리뷰)는 실측 10~20회전까지 늘어난다. 원인은 넷이다.

1. 지적에 ID가 없다 → 고친 것·거부한 것이 다음 회전에 다른 문장으로 다시 올라온다.
2. 저자가 "거부·근거"를 돌려줄 채널이 없다 → 의도된 설계가 반복 지적된다.
3. 종료 조건이 `approve` 하나다 → P3 하나만 남아도 리뷰어가 yes를 못 한다.
4. 리뷰어 스레드가 회전마다 새로 열린다 → 앞선 판단을 잊고 처음부터 다시 발견한다.

원장이 넷을 전부 닫는다. ID, 필수 저자 회신, 차단 심각도 게이트 + 회전 상한, 그리고 매 회전 같은 리뷰어 스레드 resume.

## 2. 구성 요소

| 경로 | 역할 | git |
|---|---|---|
| `templates/rubric.core.md` (플러그인) | 심각도 정의·회신 판정·출력 계약. 매 회전 맨 앞에 원문 그대로 전송 | 플러그인 |
| `.review/rubric.md` | 레포 절: 불변식(위반 = P0/P1)·리뷰 제외 생성물·도메인 용어. core 다음에 매 회전 전송 | 커밋 |
| `.review/config.json` | 리뷰어 모델·effort, base, 차단 심각도, 회전 상한, transport, scopes, gates | 커밋 |
| `.review/ledger.json` · `.review/ledger.md` | 원장(기계·사람). CLI만 쓴다. `open`이 만든다 | **gitignore** |
| `.review/runs/<run_id>/r<n>.{request.md,reply.json,events.jsonl}` | 회전별 감사 흔적 | **gitignore** |
| `scripts/review-ledger.mjs` | `init` · `open` · `reply` · `round` · `status` · `escalate` · `close` | 플러그인 |
| `hooks/hooks.json` | Stop 게이트 + PostToolUse 상기 | 플러그인 |

## 3. 회전 흐름

```
RL open [--scope <name>] [--focus "…"] [--transport inline] [--base <ref>]
   → 프로브(sandbox) → 게이트 → R1 요청문 → 리뷰어 새 스레드
   → 지적 중복 접기, F1… ID 부여, 스레드 ID 저장 후 상태 계산. R1에서도 수렴 가능
RL reply F1 fix     --evidence "node --test → 12 passed" [--commit 9be1d0c]
RL reply F3 reject  --reason "src/x.js:31 에서 이미 검증"
RL reply F4 dispute --reason "멱등키 src/y.js:44"
RL reply F6 defer   --reason "P3, ticket-123"          # P2·P3만
RL round [--effort medium]
   → 실행 상태가 open이고 모든 지적에 회신했을 때만 진행
   → 게이트 → Rn 요청문(회신·동결·검증·논쟁 목록 + 변경분) → 같은 스레드 resume
   → 리뷰어는 모든 회신 ID에 accept_fix | fix_insufficient | accept_rejection | maintain | withdraw | reopen 을 답하고
     새 지적만 낸다(다른 anchor)
   → 원장 반영, status 계산
RL status | escalate [--note] | close [--note]
```

## 4. 상태와 수렴

지적 상태: `open → fixed_claimed(저자 fix) → fixed_verified(accept_fix) | rejected_by_author → rejected_accepted(accept_rejection) | disputed(maintain ×2) | withdrawn | deferred | closed_by_user`.

```
converged ⇔ 차단 지적 중 open·fixed_claimed·rejected_by_author·disputed 가 0
            ∧ clean_streak ≥ clean_rounds_required   (clean = 새 차단 0 ∧ fix_insufficient 0 ∧ maintain 0 ∧ reopen 0)
escalated ⇔ 남은 차단 지적이 전부 disputed, 명시적 escalate 또는 재개 시 설정 불일치                       → 사용자 판정
capped    ⇔ round ≥ max_rounds 이고 미수렴                        → 사용자 판정
stalled   ⇔ 열린 집합·HEAD 동일 ∧ 전이 0 ∧ 새 차단 0 이 두 회전 연속 → 사용자 판정
```

- `blocking`에 지정한 심각도(기본 P0·P1)만 수렴을 막는다. `converged`·`capped`·`escalated` 상태에서도 아직 답하지 않은 비차단 지적(기본 P2·P3)에 `reply`로 한 번씩 회신할 수 있다. 실행 상태는 그대로 유지되고 `round`는 거부되므로 추가 판정은 없다. `capped`·`escalated` 상태에서는 여전히 사용자 판정이 필요하다.
- 같은 ID에 `maintain` 두 번이면 `disputed`로 굳고 세 번째 논쟁은 열지 않는다.
- `reopen`은 동결·검증 항목에 20자 초과 새 근거가 있을 때만 받고, 아니면 버린다.
- 요청이 실패하면 회전 수에 넣지 않는다. 프로브와 최초 리뷰, 후속 리뷰, 누락된 판정에 대한 재요청은 각각 최대 세 번 시도한다. JSONL에서 마지막 `error` 또는 `turn.failed` 이벤트를 확인한다. 둘 다 없으면 stderr에서 빈 줄, rmcp 오류, 스킬 로드 실패, 재연결 안내를 제외한 마지막 다섯 줄을 확인한다. 과부하, 용량 부족, 요청 한도 초과, HTTP 5xx 오류가 있을 때만 재시도한다. 숫자만으로는 HTTP 상태 코드로 판단하지 않는다. 회전이 실패하면 해당 시도의 이벤트 파일 경로를 표시한다. 대기 시간은 각각 5초와 10초이며 매번 해당 시간 미만의 무작위 지연을 더한다. 시도마다 새 응답 경로를 먼저 비우고 응답과 이벤트를 별도 파일(`.a2`, `.a3` 등)에 저장한다.
- 요청별 누적 실행 시간 한도는 시도 횟수 × `timeout_ms`다. 기본 설정에서 요청당 최대 60분, 판정 누락으로 재요청까지 하면 회전당 최대 120분이며 대기 시간과 게이트 실행 시간은 별도다. 프로브는 한 번에 30초씩 최대 세 번 시도한다.
- 타임아웃이나 스키마 오류만으로는 재시도하지 않는다. 타임아웃이 발생해도 `turn.completed`가 있고 해당 시도의 응답이 일반 응답과 같은 스키마 검사를 통과하면 채택하고 salvaged로 기록한다.
- 미답 회신 ID는 프로토콜 위반이다. 원장을 건드리지 않고 위반을 명시해 한 번 재요청하고, 그래도 미답이면 회전을 세지 않는다.
- `close --note`로 사용자 판정을 남긴다. 미종결 지적은 전부 `closed_by_user`.

기본값: `blocking=[P0,P1]`, `max_rounds=3`, `clean_rounds_required=1`, `timeout_ms=1200000`.

## 5. 리뷰어 호출

R1(새 스레드, 모델·effort·샌드박스 명시):

```sh
codex exec -m gpt-6.3-astra -c 'model_reasoning_effort="high"' -s read-only -C "$REPO" --skip-git-repo-check \
  --json --output-schema templates/review.schema.json -o .review/runs/<run>/r1.reply.json - < .review/runs/<run>/r1.request.md
```

R2부터는 같은 스레드를 이어 간다. `resume`은 모델과 샌드박스를 생략하면 머신 기본값을 쓴다. CLI는 매번 저장한 모델을 `-m`으로 고정한다. `resume`에서는 `-s`를 쓸 수 없어 저장한 샌드박스를 `sandbox_mode`로 지정한다.

```sh
codex exec resume "$THREAD" -m "$SAVED_MODEL" -c 'model_reasoning_effort="high"' -c 'sandbox_mode="read-only"' \
  --json --output-schema templates/review.schema.json -o .review/runs/<run>/r2.reply.json - < .review/runs/<run>/r2.request.md
```

R1에서 `thread.started`의 스레드 ID를 저장한다. 이후 응답에 ID가 없거나 저장한 ID와 다르면 재시도 없이 응답을 버린다. `codex_sandbox: "danger-full-access"`면 첫 호출과 이후 모든 호출에 `-c 'approval_policy="never"'`를 추가한다.

R1은 `effort_open`, 이후에는 `effort_round`를 쓴다. `reopen` 직후 한 회전에만 `effort_reopen`을 쓴다. 기본값은 모두 `high`다. `--effort`로 한 회전에 한해 최대 `xhigh`까지 지정할 수 있다. `max`는 허용하지 않는다. 실제 요청에 쓴 값은 `history[].effort`에 남긴다.

CLI는 재시도와 판정 누락에 따른 재요청을 포함해 매번 응답을 반영하기 전에 스레드의 rollout 파일(`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl`, 기본 경로는 `~/.codex`)을 읽는다. 호출 전후의 `turn_context` 개수를 비교해 이번 시도에서 추가된 모델·effort·샌드박스를 확인한다. 같은 스레드를 동시에 재개할 수 없다.

- 지정한 값과 다르면 응답을 버리고 회전 수에 넣지 않는다. R1이면 새 리뷰를 시작하지 않는다. 이후 회전이면 해당 턴이 스레드에 남으므로 상태를 `escalated`로 바꾼다. `close` 후 새로 `open`한다.
- 확인한 값은 `history[].reviewer`에 기록한다. rollout이나 새 `turn_context`가 없거나 필드가 누락되면 `UNVERIFIED` 경고를 출력하고 `verified: false`로 기록한 뒤 진행한다.
- 0.2.1 이하에서 시작한 리뷰의 경우 가장 오래된 rollout 파일의 첫 `turn_context`에서 `reviewer.sandbox`를 복원해 저장한다. 복원할 수 없으면 현재 설정을 대신 쓰지 않고 회전을 중단한다.
- 스키마 위반 응답은 자동으로 재시도하지 않는다. 사용자가 같은 스레드에서 다시 `round`를 실행하면 이전 응답이 문맥에 남아 있을 수 있다.

## 6. 전송 방식(transport)

- **sandbox**(기본): 리뷰어가 read-only 샌드박스에서 `git diff $(git merge-base <base> HEAD) -- <스코프 안 추적 파일>`(파일마다 `:(top,literal)` 리터럴 pathspec — `[id]` 류 이름이 글로브가 되지 않는다)을 직접 실행하고, 미추적 스코프 파일은 요청문에 열거돼 전문을 읽는다(`git diff`는 미추적 파일을 보여주지 않는다). 그 밖의 파일은 맥락용으로만 읽는다. 파일 집합은 매 회전 다시 계산하므로 `--scope`와 `open` 이후 추가된 파일이 샌드박스 전송에서도 살아남는다. R1 전에 30초 프로브(`reviewer.probe_model`, low, 셸 명령 1개)로 샌드박스 exec 생존을 확인한다. `deny-read ACLs`가 뜨면 중단하고 `--transport inline`을 권한다.
- **inline**은 도구 호출을 금지한다. R1은 merge-base, 이후에는 직전 회전 HEAD를 기준으로 파일 경로를 문자 그대로 지정해 diff를 만든다. 매번 범위 안의 미추적 텍스트 파일 전문을 보내고 삭제된 파일을 표시한다. 첫 8 KiB 안에 NUL 바이트가 있으면 바이너리로 판정한다. 추적 여부와 관계없이 바이너리는 본문 대신 바이트 수와 SHA-256 해시의 앞 12자리(16진수)를 보낸다. UTF-8이 아닌 텍스트는 latin1로 읽고 본문 앞에 이를 명시한다. R1은 용량이 허용하면 추적 중인 텍스트 파일 전문도 보낸다. diff와 필수 파일 정보가 `inline_max_bytes`를 넘거나 Git 명령이 실패하면 리뷰 전에 중단한다.

## 7. scope와 gate

- `scopes`: 이름 → `{ include, exclude }` 글로브. `open --scope <name>`으로 리뷰 파일을 제한한다. 미지정이면 base 대비 변경 파일 전부에서 `exclude`를 뺀다. 기본 `exclude`는 정확히 `.review/ledger.json`·`.review/ledger.md`·`.review/runs/**` 셋이다 — 커밋되는 `.review/config.json`과 루브릭 파일은 리뷰 대상이다. exclude 글로브는 첫 경로 세그먼트와 같을 때도 매칭되므로 `.review` 한 단어는 그 파일들을 숨긴다.
- `scopes.<name>.rubric`: 선택 항목. 그 스코프를 고르면 `rubric.md` 뒤에 이어 보낼 추가 루브릭 파일 경로(레포 루트 기준). 원장이 경로를 기억해 이후 회전에도 같이 간다.
- `gates`: R1과 매 회전 직전에 CLI가 실행하는 셸 명령(테스트·린트·예산 검사). 종료 코드와 출력 꼬리를 `## Deterministic gates` 절로 요청문에 붙여 리뷰어가 저자 말이 아니라 기계 근거를 본다. 게이트 실패가 회전을 막지는 않는다.

## 8. 저자 규칙

- 인스턴스가 아니라 **계열**을 닫는다. 리뷰어는 표면 반례 하나만 준다. 같은 클래스의 다른 경로를 먼저 찾아 막고 회신에 적는다.
- fix 회신은 실행한 명령과 결과를 적는다. "고쳤다"는 근거가 아니다.
- 거부·논쟁은 `file:line`을 적는다. 리뷰어가 추적할 수 없는 거부는 `maintain`을 부른다.
- 리뷰어는 파일을 고치지 않는다. 다른 데 위임한 구현물도 저자 산출물로 다시 리뷰된다.
- 리뷰어에게 작성 엔진을 밝히지 않는다.

## 9. 훅

- **Stop**: 원장이 `open`이고 차단 지적이 남았으면 턴을 끝낼 수 없다. 안내에는 저자가 회신할 모든 지적과 다음 명령이 표시된다. `capped`·`escalated`·`stalled`는 stderr에 알리고 통과. `stop_hook_active`·원장 없음·파싱 실패는 무음 통과.
- **PostToolUse(Edit | Write | MultiEdit)**: open·fixed_claimed·rejected_by_author 지적이 가리키는 파일을 편집하면 다음 회전 전에 회신하라는 상기를 넣는다. 원장은 바꾸지 않는다.
- 둘 다 `<repo>/.review/ledger.json`만 읽으므로 `init` 안 한 레포에서는 아무 일도 하지 않는다.
- 다른 Stop 시점 재리뷰 게이트(예: Codex 컴패니언 플러그인의 것)를 함께 켜지 않는다. 원장 없이 매 stop마다 재리뷰하는 것이 무한 핑퐁의 원인이다.
