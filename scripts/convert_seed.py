#!/usr/bin/env python3
"""Muse getstate export 또는 event-db JSON을 외부 배포용 seed로 변환한다.

출력:
  public/data/events.json   프론트엔드(1단계, 로그인 없음)가 읽는 정규화 데이터
  supabase/seed.sql         Supabase에 upsert 하는 seed (dedupe_key 기준 멱등)

사용:
  python3 scripts/convert_seed.py --from-event-db ~/workspace/event-db
  python3 scripts/convert_seed.py --from-getstate ./getstate-export.json
"""
import argparse, datetime, hashlib, json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"01[016789]-?\d{3,4}-?\d{4}")

def scrub(text):
    if not isinstance(text, str):
        return text
    text = EMAIL_RE.sub("공식페이지에 안내된 이메일", text)
    return PHONE_RE.sub("공식페이지에 안내된 연락처", text)

def dedupe_key(title, url):
    return hashlib.sha256(f"{title.strip()}|{url.strip()}".encode()).hexdigest()[:32]

def prize_value(p):
    return p.get("face_value_krw") or p.get("estimated_market_value_krw") or 0

# 참여 방법 요약은 행동만 남긴다. 자격·대상 문장은 사전조건 태그로 분리하고,
# 선정·지급·제외 같은 규칙 문장은 참여 방법이 아니므로 제외한다.
ACTION_RE = re.compile(
    r"(참여|응모|신청|가입|구매|결제|이용|방문|댓글|팔로우|공유|작성|제출|인증|개설|입금|이체|거래|"
    r"수강|완료|클릭|선택|투표|설문|응답|등록|예약|주문|수리|개통|송금|기부|촬영|업로드|게시|태그|"
    r"초대|접속|로그인|확인|조회|검색|퀴즈|맞히|뽑기|돌리기|스크래치|출석|미션|체험|시청|구독|"
    r"좋아요|저장|리그램|스토리|후기|리뷰|제안|출품|지원|상담|견적|시승|탑승|숙박|식사|교체|점검|선물|배달|"
    r"발급|유지|동의|입력|스캔|접수|체크인|열기|사용|계약|매수|순매수|이전|주유|출고|구성|찾기|"
    r"참석|설정|긁기|모으기|적립|전환|해지|변경|추가|친구\s*추가|게임|플레이|인증샷|댓글|댓글달기)"
)
ELIGIBILITY_RE = re.compile(
    r"(만\s*대상|만\s*참여|만\s*가능|대상\s*$|대상입니다|구성원|최종\s*등록자|등록자만|재학생|졸업생|"
    r"지원자만|회원\s*필요|회원\s*대상|고객\s*대상|보유자|보유\s*및|가입자만|신규\s*가입자|거주자|"
    r"주소지|개인회원|법인회원|사업자|대학생|대학원생|청소년|성인|내국인|외국인|자격|"
    r"\d{4}\s*[~\-–]\s*\d{4}년생|\d{4}년생|만?\s*\d+\s*세\s*(이상|이하)|연령|지역\s*거주|"
    r"조건\s*충족자|실적\s*없음|참여\s*가능\s*$|대상\s*카드|대상\s*모델|대상\s*고객|대상\s*회원|이상\s*보유\s*$|보유\s*$)"
)
SELECTION_OR_RULE_RE = re.compile(
    r"^(참여\s*후\s*)?(추첨|심사|선착순)?\s*(으로\s*)?선정$|^심사\s*선정$|^본선\s*발표[·\s]*평가$|"
    r"순으로\s*선정|사람\s*중\s*추첨|명\s*추첨$|당첨\s*시|당첨자\s*부담|제세공과금|추첨\s*제외|"
    r"당첨\s*취소|재추첨|제외될\s*수|제외\s*항목|순번제\s*지급|지급\s*예정|연회비|환불\s*불가"
)

def clean_tag(text):
    tag = re.sub(r"\s+", " ", str(text)).strip(" .·/-")
    tag = re.sub(r"(만\s*대상|만\s*참여\s*가능|만\s*참여|대상입니다|대상|필요|참여\s*가능)$", "", tag).strip()
    return tag

def split_participation_steps(raw_steps):
    """(행동 단계, 사전조건 태그로 분리할 자격 문장, 제외한 규칙 문장) 반환."""
    actions, tags, dropped = [], [], []
    for raw_step in raw_steps:
        step = scrub(str(raw_step)).strip()
        if not step or step.startswith("부담"):
            continue
        # 한 줄에 자격과 행동이 ' / ' 또는 ';'로 붙은 경우 절 단위로 나눈다.
        clauses = [c.strip() for c in re.split(r"\s+/\s+|;", step) if c.strip()]
        for clause in clauses:
            if SELECTION_OR_RULE_RE.search(clause) and not re.search(
                    r"(댓글|팔로우|공유|구매|결제|신청|응모|작성|제출|가입|방문|참여해|참여하)", clause):
                dropped.append(clause)
            elif ELIGIBILITY_RE.search(clause) and not ACTION_RE.search(clause):
                tag = clean_tag(clause)
                if tag:
                    tags.append(tag)
            else:
                actions.append(clause)
    # 순서 유지 중복 제거
    return list(dict.fromkeys(actions)), list(dict.fromkeys(tags)), dropped

# 공식페이지로 확인해 바로잡은 참여 방법. 원본 getstate/event-db가 아직
# 태그형 요약이어도 매일 변환 때 되돌아가지 않도록 여기서 고정한다.
PARTICIPATION_OVERRIDES = {
    ("한화자산운용", "PLUS ETF 월배당 시리즈 보유 인증 이벤트"): [
        "계좌 유형(개인연금·퇴직연금·일반)에 맞는 대상 PLUS ETF를 조합해 10주 이상 보유",
        "보유 내역(계좌명·계좌번호·상품명·보유 수량) 캡처를 이벤트 참여 폼에 제출",
    ],
    ("NH농협은행", "올원 연말 감사제"): [
        "NH올원뱅크 앱에서 '올원 연말 감사제' 경품 응모",
        "추가 이벤트 1(소문내기): NH농협은행 SNS 팔로우 후 댓글에 친구 태그",
        "추가 이벤트 2(나에게 한마디): 나에게 보내는 격려 한마디 댓글 작성",
    ],
    # 공식페이지 확인: 댓글만이 아니라 영상 커리큘럼 시청이 핵심 행동이다.
    ("메가스터디", "과학적 통합사회가 기대되는 이유"): [
        "최적 선생님 영상 커리큘럼 시청",
        "기대되는 커리큘럼 선택",
        "선택한 이유 작성",
    ],
    ("엔투엔바이오", "[런칭 기념] 인스타그램 팔로우 이벤트 · 총 66명 당첨 (12.24까지)"): [
        "인스타그램 공식 계정 @nton.official 팔로우",
        "이벤트 게시물에 런칭 축하 댓글 작성하고 친구 1명 태그",
        "공식 사이트 이벤트 페이지 하단에 참여완료와 본인 인스타그램 아이디 댓글 작성",
    ],
    ("LG유플러스", "LG U+ 인터넷+IPTV 직장인 BIG FESTA 경품 추첨"): [
        "인터넷+IPTV 가입 상담 신청",
        "임직원 본인 명의로 인터넷+IPTV 신규 가입",
        "2027-01-22까지 인터넷 설치 완료",
    ],
}

# 실제 단계가 아니라 특징 태그만 나열한 요약. 모든 단계가 여기에 해당하면
# 공식페이지 재확인 대상으로 남긴다(예: SNS 팔로우·댓글 / 친구 초대 / 잔고 유지).
TAG_ONLY_STEPS = {
    "SNS 팔로우·댓글", "SNS 팔로우", "SNS 댓글", "친구 초대", "친구 태그",
    "잔고 유지", "구매", "상품 구매", "제품 구매", "방문", "매장 방문",
    "오프라인 방문", "현장 방문", "현장 참여", "회원가입", "신규 회원가입",
    "앱 설치", "공유", "댓글", "팔로우", "좋아요", "리그램", "결제", "주문",
    "순입금", "자산 입금", "자산 이전", "계좌 개설", "카드 발급", "자동이체",
    "상담", "견적 상담",
    # 핵심 행동·부담이 빠진 축약 표현. 단독이거나 전부 이 수준이면 검수 대상.
    "설문 응답", "설문 참여", "미션 참여", "미션 완료", "이벤트 참여",
    "유튜브 댓글", "인스타그램 댓글", "인스타그램 팔로우", "유튜브 구독",
    "SNS 좋아요", "SNS 공유", "SNS 공개 게시", "리뷰 작성", "후기 작성",
    "강의 수강", "영상 시청", "퀴즈 참여", "투표 참여", "응모", "신청",
    "인증", "제출", "게임 참여", "체험 참여",
}

def normalize_step(step):
    return re.sub(r"\s+", " ", str(step)).strip(" .·/-")

def is_tag_only_participation(steps):
    normalized = [normalize_step(x) for x in steps if str(x).strip()]
    return bool(normalized) and all(x in TAG_ONLY_STEPS for x in normalized)

def is_overcompressed_participation(steps):
    """'SNS 댓글'처럼 무엇 때문에/무엇을 보고·사고·방문해 하는지가 빠진 요약."""
    normalized = [normalize_step(x) for x in steps if str(x).strip()]
    if not normalized:
        return True
    if all(x in TAG_ONLY_STEPS for x in normalized):
        return True
    # 한 단계뿐인데 대상·조건·금액·반복 같은 구체 정보가 전혀 없으면 축약으로 본다.
    return len(normalized) == 1 and len(normalized[0]) <= 10 and not re.search(
        r"(\d|만원|이상|매일|매주|후|위해|대상|제품|상품|강의|영상|매장|현장)", normalized[0])

# 참여 여부 판단에 중요한 부담 범주. 요약에 이 범주가 빠졌으면 원본 상세
# 단계·자격·조건 문장에서 근거 있는 문장을 끌어와 보강한다.
BURDEN_PATTERNS = {
    "시청·수강": r"(시청|수강|인강|강의|영상|라이브|설명회|특강|학습)",
    "방문": r"(방문|현장|매장|전시장|체크인|탑승|숙박|식사)",
    "지출": r"(구매|결제|주문|기부|계약|출고|개통|렌탈|구독|이용권|영수증)",
    "자산": r"(입금|입고|이전|잔고|유지|거래|매수|순매수|자동납부|자동이체)",
    "제작": r"(제작|촬영|업로드|디자인|논문|제안서|작품|숏폼|영상\s*제출|사진)",
    "친구": r"(친구|초대|태그|소환|공유)",
    "공개게시": r"(공개\s*게시|피드|스토리|리그램|해시태그|블로그|후기|리뷰)",
    "반복": r"(매일|매주|누적|반복|출석|미션|스탬프|모으기|적립)",
    "인증제출": r"(인증|캡처|제출|폼|설문|응답|퀴즈|정답|투표|댓글|작성)",
    "가입개설": r"(회원가입|가입|계좌\s*개설|카드\s*발급|앱\s*설치|등록)",
    "상담체험": r"(상담|견적|체험|시승|테스트|게임|플레이|근무|지원)",
}

def burden_categories(steps):
    text = " ".join(str(s) for s in steps)
    return {name for name, pat in BURDEN_PATTERNS.items() if re.search(pat, text)}

# 참여 방법에서 빼는 비핵심 단계: 발표 확인·수령·신원정보 입력 세부 절차.
NON_CORE_STEP_RE = re.compile(
    r"(발표\s*확인|당첨\s*안내|결과.*확인|수령|개별\s*(안내|통보)|라이브\s*추첨\s*확인|"
    r"당첨자\s*발표|제외될\s*수|당첨자\s*부담|제세공과금|양도·환불|유효기간|"
    r"실명\s*인증|개인정보.*동의|마케팅.*동의|이름[·\s]*휴대폰|휴대전화\s*번호\s*입력|"
    r"성함[·\s]*휴대전화|로그인한다$|로그인$|게시물을?\s*연다$|페이지\s*접속$)")

def clean_detailed_steps(steps):
    cleaned = []
    for step in steps or []:
        text = scrub(str(step)).strip()
        if not text or NON_CORE_STEP_RE.search(text):
            continue
        # '선택' 단계는 확률 상승 등 의미가 있을 때만 유지한다.
        cleaned.append(text)
    return list(dict.fromkeys(cleaned))

_DETAILED_STEPS_CACHE = None
def detailed_steps_from_event_db():
    """event-db 원본 participation_steps 맵. getstate 요약이 축약돼 있어도
    수집 당시 공식페이지 근거로 적힌 상세 단계를 복원하기 위함이다."""
    global _DETAILED_STEPS_CACHE
    if _DETAILED_STEPS_CACHE is not None:
        return _DETAILED_STEPS_CACHE
    result = {}
    event_db = ROOT.parent / "event-db"
    if event_db.is_dir():
        for f in sorted(event_db.glob("events*.json")):
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            rows = data.get("events", []) if isinstance(data, dict) else data
            for row in rows if isinstance(rows, list) else []:
                if isinstance(row, dict) and row.get("participation_steps"):
                    result[(scrub(row.get("organizer") or ""), scrub(row.get("title") or ""))] = \
                        clean_detailed_steps(row["participation_steps"])
        corr = event_db / "audit_2026-12-23/corrections.json"
        if corr.exists():
            try:
                for c in json.loads(corr.read_text(encoding="utf-8")):
                    rec = c.get("corrected_record") or {}
                    if rec.get("participation_steps"):
                        result[(scrub(rec.get("organizer") or ""),
                                scrub(rec.get("title") or c.get("match_title") or ""))] = \
                            clean_detailed_steps(rec["participation_steps"])
            except (OSError, ValueError):
                pass
    _DETAILED_STEPS_CACHE = result
    return result

def burden_clauses_from_text(raw, covered):
    """자격 요약·조건 설명에서 빠진 부담 행동 문장만 추출한다(근거 있는 문장만)."""
    texts = [str(raw.get("eligibility_summary") or raw.get("eligibilitySummary") or "")]
    for c in raw.get("conditions") or []:
        texts.append(str(c.get("description") or ""))
    clauses = []
    for text in texts:
        for clause in re.split(r"[.;。]\s*|,\s*(?=[^,]{0,40}(?:해야|하면|시|후))", scrub(str(text))):
            clause = clause.strip(" .")
            if not (8 <= len(clause) <= 90):
                continue
            cats = burden_categories([clause])
            # 자격 대상 설명이 아니라 실제 행동 동사가 있는 문장만 쓴다.
            if not cats - covered:
                continue
            if not re.search(r"(해야|하면|후|시|완료|제출|공유|접속|시청|수강|구매|방문|인증|작성|참여|응모|기부|결제|가입|개설|유지|모으|플레이|근무)", clause):
                continue
            if NON_CORE_STEP_RE.search(clause):
                continue
            if re.match(r"^(오프라인|온라인|대상|자격)\s*[:：]", clause):
                continue
            if ELIGIBILITY_RE.search(clause) and not re.search(r"(해야|완료|제출|공유|시청|수강)", clause):
                continue
            clauses.append(clause)
            covered |= cats
    return clauses[:2]

def enrich_participation_steps(steps, raw, organizer, title):
    """축약 요약을 원본 상세 단계로 보강한다. 근거 없는 단계는 만들지 않는다."""
    detailed = detailed_steps_from_event_db().get((organizer, title), [])
    current = clean_detailed_steps(steps)
    if detailed:
        # 상세 단계가 부담 범주를 더 많이 드러내거나 현재가 축약형이면 상세 우선.
        if is_overcompressed_participation(current) or \
                burden_categories(detailed) - burden_categories(current) or \
                sum(len(s) for s in detailed) > sum(len(s) for s in current) * 1.4:
            merged = list(detailed)
            covered = burden_categories(merged)
            for step in current:
                if normalize_step(step) in TAG_ONLY_STEPS:
                    continue
                if burden_categories([step]) - covered and step not in merged:
                    merged.append(step)
                    covered |= burden_categories([step])
            current = merged
    # 그래도 빠진 부담이 자격·조건 문장에 근거로 있으면 그 문장을 붙인다.
    extra = burden_clauses_from_text(raw, burden_categories(current))
    for clause in extra:
        if clause not in current:
            current.append(clause)
    # 카드 표시용 상한: 부담 범주가 많은 단계를 우선해 최대 5단계.
    if len(current) > 5:
        ranked = sorted(enumerate(current),
                        key=lambda x: (-len(burden_categories([x[1]])), x[0]))
        keep = sorted(i for i, _ in ranked[:5])
        current = [current[i] for i in keep]
    return current

# 새 특징 자동 추가: 기존 고정 특징(온라인/지출/방문/SNS/친구 초대 등)으로
# 설명되지 않는 반복 키워드·조건을 특징 후보로 추출한다. 후보는 events.json의
# feature_candidates로 포함돼 프론트 누적 학습 대상이 되고, 전체 목록은
# audit/feature-candidates.*에 남는다.
KNOWN_FEATURE_TOKENS = {
    "온라인", "짧게", "끝나는", "추가", "지출", "자산", "이동", "잔고", "유지", "신규", "계좌",
    "카드", "발급", "공개", "sns", "게시", "오프라인", "방문", "친구", "초대", "공유", "댓글",
    "팔로우", "구독", "퀴즈", "설문", "투표", "구매", "결제", "앱", "설치", "회원가입", "가입",
    "인증", "제출", "반복", "개인정보", "금융", "경품", "이벤트", "참여", "응모", "신청", "작성",
    "이용", "확인", "선택", "등록", "완료", "필요", "대상", "고객", "회원", "공식", "페이지",
    "안내", "세부", "방법", "조건", "기준", "이상", "이하", "이내", "기간", "동안", "경우",
    "관련", "통해", "위해", "대한", "있는", "없는", "있으면", "없으면", "또는", "및", "등",
    "것", "수", "때", "후", "전", "중", "내", "외", "각", "총", "최대", "최소", "매일", "매주",
    "추첨", "선정", "당첨", "지급", "발표", "마감", "시작", "종료", "진행", "제공", "가능",
    "불가", "제외", "포함", "해당", "기타", "일반", "특별", "본인", "개인", "정보", "동의",
    "로그인", "접속", "클릭", "입력", "조회", "검색", "좋아요", "리그램", "스토리", "태그",
    "후기", "리뷰", "상담", "견적", "주문", "예약", "개설", "입금", "이체", "거래", "송금",
    "기부", "촬영", "업로드", "수강", "체험", "시청", "미션", "출석", "게임", "플레이",
    "계정", "필수", "참여자", "누구나", "이용자", "게시물", "중복", "제한", "당첨자", "1인",
    "전원", "모든", "각종", "다양한", "함께", "바로", "지금", "오늘", "내일", "올해", "연말",
    "크리스마스", "선물", "증정", "혜택", "할인", "쿠폰", "무료", "유료", "금액", "만원",
}
TOKEN_RE = re.compile(r"[0-9A-Za-z가-힣]{2,}")
PARTICLE_RE = re.compile(r"(을|를|이|가|은|는|에|에서|으로|로|와|과|도|만|의|에게|한테|부터|까지)$")
ENDING_RE = re.compile(r"(해요|합니다|했어요|이에요|예요|입니다|하고|하여|하면|해서|하기|한다|된다|되는|있는|없는)$")

def clean_feature_token(token):
    t = PARTICLE_RE.sub("", str(token).lower())
    t = ENDING_RE.sub("", t)
    return PARTICLE_RE.sub("", t)

def event_candidate_tokens(event):
    texts = [
        *(event.get("participation_summary") or []),
        event.get("eligibility_summary") or "",
        *(event.get("prerequisite_tags") or []),
        *[f"{c.get('title') or ''} {c.get('description') or ''}"
          for c in (event.get("conditions") or [])],
    ]
    tokens = set()
    for text in texts:
        for raw in TOKEN_RE.findall(str(text)):
            token = clean_feature_token(raw)
            if len(token) < 2 or token in KNOWN_FEATURE_TOKENS:
                continue
            if token.isdigit() or re.fullmatch(r"\d+(원|명|세|년|월|일|개|회|만원|억원)?", token):
                continue
            tokens.add(token)
    return tokens

def attach_feature_candidates(events, min_event_count=3, max_per_event=8):
    """반복 등장하는 미설명 키워드를 특징 후보로 붙이고 전체 목록을 반환한다."""
    from collections import Counter, defaultdict
    df = Counter()
    examples = defaultdict(list)
    per_event = []
    for event in events:
        tokens = event_candidate_tokens(event)
        per_event.append(tokens)
        for token in tokens:
            df[token] += 1
            if len(examples[token]) < 5:
                examples[token].append({
                    "organizer": event.get("organizer") or "",
                    "title": event.get("title") or "",
                    "official_url": event.get("official_url") or "",
                })
    candidates = {
        token: {
            "key": f"candidate:{token}",
            "label": token,
            "keywords": [token],
            "event_count": count,
            "source": "auto",
            "examples": examples[token],
        }
        for token, count in df.items() if count >= min_event_count
    }
    for event, tokens in zip(events, per_event):
        ranked = sorted(
            (candidates[t] for t in tokens if t in candidates),
            key=lambda c: (-c["event_count"], c["label"]),
        )[:max_per_event]
        event["feature_candidates"] = [
            {k: c[k] for k in ("key", "label", "keywords", "event_count", "source")}
            for c in ranked
        ]
    return sorted(candidates.values(), key=lambda c: (-c["event_count"], c["label"]))

def raw_participation_steps(raw):
    """원본 참여 방법을 조건 설명보다 우선한다.

    우선순위: participation_steps > participationMethod > participation_summary
    > conditions[].description(최후 fallback). 조건 설명에는 자격·규칙이 섞여
    있으므로 fallback으로 쓸 때도 split_participation_steps로 걸러낸다.
    """
    steps = raw.get("participation_steps") or raw.get("participationSteps")
    if isinstance(steps, str):
        steps = steps.splitlines()
    if steps:
        return [s for s in steps if str(s).strip()]
    method = raw.get("participationMethod") or raw.get("participation_method")
    if method:
        return [s for s in str(method).splitlines() if s.strip()]
    summary = raw.get("participation_summary") or raw.get("participationSummary")
    if isinstance(summary, str):
        summary = summary.splitlines()
    if summary:
        return [s for s in summary if str(s).strip()]
    return [c.get("description") or c.get("title") for c in (raw.get("conditions") or [])
            if c.get("description") or c.get("title")]


def added_at(raw, key):
    """DB 추가일: 원본 created/added/imported가 있으면 쓰고, 없으면
    dedupe_key에 박힌 날짜(kr-YYYYMMDD-, kr-all-YYYYMMDD- 등)를 쓴다."""
    for field in ("added_at", "addedAt", "created_at", "createdAt",
                  "imported_at", "importedAt"):
        value = raw.get(field)
        if value:
            return str(value)
    m = re.search(r"(20\d{2})(\d{2})(\d{2})", key or "")
    if m:
        try:
            return datetime.date(int(m.group(1)), int(m.group(2)),
                                 int(m.group(3))).isoformat()
        except ValueError:
            return None
    return None


# dedupe_key에 날짜가 없는 초기 건의 추가일 (event-db 파일 기준 확인).
ADDED_AT_OVERRIDES = {
    "sinan-1004-name-2026": "2026-12-23",
    "emart-ai-cart-2026": "2026-12-23",
    "byd-merry-christmas-2026": "2026-12-23",
    "shinhan-utility-autopay-2026": "2026-12-23",
    "shinhan-hi-point-iphone-duo-2027": "2026-12-23",
    # 2026-12-24 매일 업데이트 신규 4건 (events_daily_2026-12-24.json)
    "import-e04ce90e8590a17d": "2026-12-24",
    "import-4ee285a3636d7635": "2026-12-24",
    "import-2ef3a8acd7f80a5a": "2026-12-24",
    "import-8cd72f48bf19ec78": "2026-12-24",
}

def daily_added_dates():
    """events_daily_YYYY-MM-DD.json 제목 -> 추가일. 이후 매일 업데이트분도
    dedupe_key에 날짜가 없어도 최신순에 반영되게 한다."""
    dates = {}
    event_db = ROOT.parent / "event-db"
    if event_db.is_dir():
        for f in sorted(event_db.glob("events_daily_*.json")):
            m = re.search(r"(\d{4}-\d{2}-\d{2})", f.name)
            if not m:
                continue
            try:
                rows = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(rows, dict):
                rows = rows.get("events", [])
            for row in rows:
                if isinstance(row, dict) and row.get("title"):
                    dates[row["title"].strip()] = m.group(1)
    return dates

def normalize(raw, daily_dates=None):
    title = scrub(raw.get("title") or raw.get("canonical_title") or "")
    url = raw.get("official_url") or raw.get("officialUrl") or ""
    if not title or not url:
        return None
    tiers = raw.get("prize_tiers") or raw.get("prizes") or ([raw["prize"]] if raw.get("prize") else [])
    prizes = []
    for p in tiers:
        prizes.append({
            "rank_label": p.get("rank_label") or p.get("rankLabel"),
            "prize_name": scrub(p.get("prize_name") or p.get("prizeName") or p.get("name") or ""),
            "prize_type": p.get("prize_type") or p.get("prizeType") or p.get("type"),
            "quantity": p.get("quantity"),
            "face_value_krw": p.get("face_value_krw", p.get("faceValueKrw")),
            "estimated_market_value_krw": p.get("estimated_market_value_krw", p.get("estimatedMarketValueKrw")),
            "selection_method": p.get("selection_method") or p.get("selectionMethod"),
        })
    prizes = [p for p in prizes if p["prize_name"]]
    prizes.sort(key=prize_value, reverse=True)  # 1인당 경품가액 높은 순
    original_steps = raw_participation_steps(raw)
    steps, extracted_tags, dropped_rules = split_participation_steps(original_steps)
    override = PARTICIPATION_OVERRIDES.get((scrub(raw.get("organizer") or ""), title))
    if override:
        steps = list(override)
        extracted_tags = []
    else:
        steps = enrich_participation_steps(
            steps, raw, scrub(raw.get("organizer") or ""), title)
    prerequisite_tags = [scrub(t) for t in
                         (raw.get("prerequisite_tags") or raw.get("prerequisiteTags") or []) if t]
    for tag in extracted_tags:
        # 기존 태그와 포함 관계면 중복으로 보지 않고 기존 구체 태그를 유지한다.
        if not any(tag in existing or existing in tag for existing in prerequisite_tags):
            prerequisite_tags.append(tag)
    prerequisite_tags = list(dict.fromkeys(prerequisite_tags))
    est = raw.get("resource_estimate") or (raw.get("estimates") or [{}])[0]
    confidence = raw.get("confidence_score", raw.get("confidence", 0.5))
    key = raw.get("dedupe_key") or raw.get("dedupeKey") or dedupe_key(title, url)
    return {
        "dedupe_key": key,
        "added_at": added_at(raw, key) or ADDED_AT_OVERRIDES.get(key)
            or (daily_dates or {}).get(title),
        "title": title,
        "organizer": scrub(raw.get("organizer") or ""),
        "category": raw.get("category"),
        "event_type": raw.get("event_type") or raw.get("eventType") or "draw",
        "start_at": raw.get("start_at") or raw.get("startAt"),
        "deadline_at": raw.get("deadline_at") or raw.get("deadlineAt"),
        "deadline_precision": raw.get("deadline_precision") or raw.get("deadlinePrecision") or "day",
        "announcement_at": raw.get("announcement_date") or raw.get("announcement_at") or raw.get("announcementAt"),
        "announcement_note": scrub(raw.get("announcement_note") or raw.get("announcementNote") or ""),
        "winner_url": raw.get("winner_url") or raw.get("winnerUrl") or "",
        "logo_domain": raw.get("logo_domain") or raw.get("logoDomain") or "",
        "logo_url": raw.get("logo_url") or raw.get("logoUrl") or "",
        "official_url": url,
        "eligibility_summary": scrub(raw.get("eligibility_summary") or raw.get("eligibilitySummary") or ""),
        "participation_summary": steps,
        "prerequisite_tags": prerequisite_tags,
        "_participation_audit": {
            "original_steps": [scrub(str(s)) for s in original_steps],
            "extracted_tags": extracted_tags,
            "dropped_rules": dropped_rules,
        },
        "max_prize_value_krw": raw.get("max_prize_value_krw") or raw.get("maxPrizeValueKrw")
            or max([prize_value(p) for p in prizes], default=None),
        "confidence_score": confidence,
        "needs_detail_check": bool(confidence is not None and confidence <= 0.5),
        "prizes": prizes,
        "conditions": [
            {"condition_type": c.get("type") or c.get("condition_type") or c.get("conditionType") or "other",
             "title": scrub(c.get("title") or ""), "description": scrub(c.get("description") or ""),
             "numeric_value": c.get("numeric_value", c.get("numericValue")),
             "numeric_unit": c.get("numeric_unit", c.get("numericUnit"))}
            for c in (raw.get("conditions") or [])],
        "resource_estimate": {
            "minutes_min": est.get("estimated_minutes_min", est.get("minutes_min", est.get("minutesMin"))),
            "minutes_max": est.get("estimated_minutes_max", est.get("minutes_max", est.get("minutesMax"))),
            "upfront_spend_krw": est.get("upfront_spend_krw", est.get("upfrontSpendKrw", 0)) or 0,
            "locked_amount_krw": est.get("locked_amount_krw", est.get("lockedAmountKrw", 0)) or 0,
            "locked_days": est.get("locked_days", est.get("lockedDays", 0)) or 0,
            "visit_required": bool(est.get("travel_required", est.get("visit_required", est.get("travelRequired", False)))),
            "sns_public_required": bool(est.get("sns_public_required", est.get("snsRequired", False))),
            "new_account_required": bool(est.get("new_account_required", est.get("newAccountRequired", False))),
            "new_card_required": bool(est.get("new_card_required", est.get("newCardRequired", False))),
            "repeat_required": bool(est.get("recurring_obligation", est.get("repeat_required", est.get("recurringObligation", False)))),
            "privacy_level": est.get("privacy_level", est.get("privacyLevel", 0)) or 0,
            "assumptions": scrub(est.get("assumptions") or est.get("note") or ""),
        },
    }

def load_event_db(path):
    names = ["events_2026-12-23.json", "events_noncontest_2026-12-23.json",
             "events_all_2026-12-23.json"]
    rows = []
    for name in names:
        f = pathlib.Path(path) / name
        if f.exists():
            rows += json.loads(f.read_text(encoding="utf-8"))
    # 전수 감사 교정 적용: corrected_record로 교체하고 remove 판정은 제외한다.
    corr_file = pathlib.Path(path) / "audit_2026-12-23/corrections.json"
    if corr_file.exists():
        corrections = json.loads(corr_file.read_text(encoding="utf-8"))
        by_title = {c.get("match_title"): c for c in corrections}
        merged = []
        for row in rows:
            c = by_title.get(row.get("title"))
            if c and c.get("verdict") == "remove":
                continue
            if c and c.get("corrected_record"):
                row = {**row, **c["corrected_record"]}
            merged.append(row)
        rows = merged
    # 발표일 조사 결과 병합 (제목 기준, 기존 값 우선)
    ann_file = pathlib.Path(path) / "announcement_dates_2026-12-23.json"
    if ann_file.exists():
        ann = {a.get("title"): a for a in json.loads(ann_file.read_text(encoding="utf-8"))}
        for row in rows:
            a = ann.get(row.get("title"))
            if a:
                row.setdefault("announcement_date", a.get("announcement_date") or a.get("announcement_at"))
                if not row.get("announcement_date"):
                    row["announcement_date"] = a.get("announcement_date") or a.get("announcement_at")
                row.setdefault("announcement_note", a.get("announcement_note"))
    for f in sorted(pathlib.Path(path).glob("events_daily_*.json")):
        rows += json.loads(f.read_text(encoding="utf-8"))
    return rows

def sql_str(v):
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"

def sql_array(values):
    if not values:
        return "'{}'::text[]"
    return "array[" + ",".join(sql_str(v) for v in values) + "]::text[]"

def write_seed_sql(events, out):
    lines = ["-- 자동 생성 seed. dedupe_key 기준 멱등 upsert. 직접 수정하지 말 것.", "begin;"]
    for e in events:
        lines.append(
            "insert into public.events (dedupe_key,title,organizer,category,event_type,start_at,deadline_at,"
            "deadline_precision,announcement_at,announcement_note,official_url,eligibility_summary,"
            "participation_summary,prerequisite_tags,max_prize_value_krw,confidence_score,needs_detail_check,created_at) values ("
            + ",".join([sql_str(e["dedupe_key"]), sql_str(e["title"]), sql_str(e["organizer"]),
                        sql_str(e["category"]), sql_str(e["event_type"]), sql_str(e["start_at"]),
                        sql_str(e["deadline_at"]), sql_str(e["deadline_precision"]), sql_str(e["announcement_at"]),
                        sql_str(e["announcement_note"]), sql_str(e["official_url"]), sql_str(e["eligibility_summary"]),
                        sql_array(e["participation_summary"]), sql_array(e["prerequisite_tags"]),
                        sql_str(e["max_prize_value_krw"]), sql_str(e["confidence_score"]),
                        sql_str(e["needs_detail_check"]),
                        sql_str(e.get("added_at")) + "::timestamptz"])
            + ") on conflict (dedupe_key) do update set title=excluded.title, deadline_at=excluded.deadline_at,"
              "announcement_at=excluded.announcement_at, participation_summary=excluded.participation_summary,"
              "max_prize_value_krw=excluded.max_prize_value_krw, needs_detail_check=excluded.needs_detail_check,"
              "created_at=coalesce(excluded.created_at, events.created_at), updated_at=now();")
        lines.append(
            "delete from public.prizes where event_id = (select id from public.events where dedupe_key = "
            + sql_str(e["dedupe_key"]) + ");")
        for i, p in enumerate(e["prizes"]):
            lines.append(
                "insert into public.prizes (event_id,rank_label,prize_name,prize_type,quantity,face_value_krw,"
                "estimated_market_value_krw,selection_method,sort_order) select id,"
                + ",".join([sql_str(p["rank_label"]), sql_str(p["prize_name"]), sql_str(p["prize_type"]),
                            sql_str(p["quantity"]), sql_str(p["face_value_krw"]),
                            sql_str(p["estimated_market_value_krw"]), sql_str(p["selection_method"]), str(i)])
                + " from public.events where dedupe_key = " + sql_str(e["dedupe_key"]) + ";")
    lines.append("commit;")
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from-event-db")
    ap.add_argument("--from-getstate")
    args = ap.parse_args()
    if args.from_getstate:
        data = json.loads(pathlib.Path(args.from_getstate).read_text(encoding="utf-8"))
        rows = data.get("events", data) if isinstance(data, dict) else data
        source = f"getstate export: {args.from_getstate}"
    elif args.from_event_db:
        rows = load_event_db(args.from_event_db)
        source = f"event-db files: {args.from_event_db}"
    else:
        sys.exit("--from-event-db 또는 --from-getstate 중 하나가 필요하다")
    by_key = {}
    daily_dates = daily_added_dates()
    for raw in rows:
        e = normalize(raw, daily_dates)
        if e:
            by_key[e["dedupe_key"]] = e
    events = sorted(by_key.values(), key=lambda e: (e["deadline_at"] or "9999", e["title"]))
    feature_candidates = attach_feature_candidates(events)
    # P1: 자격·규칙을 걷어낸 뒤 행동 표현이 전혀 없는 항목. 임의로 방법을
    # 만들지 않고 공식페이지 재확인 목록으로 남긴다.
    p1 = []
    for e in events:
        audit = e.pop("_participation_audit", {})
        tag_only = is_tag_only_participation(e["participation_summary"])
        overcompressed = is_overcompressed_participation(e["participation_summary"])
        if tag_only or overcompressed or not e["participation_summary"] or not any(
                ACTION_RE.search(s) for s in e["participation_summary"]):
            p1.append({
                "organizer": e["organizer"], "title": e["title"],
                "official_url": e["official_url"],
                "original_steps": audit.get("original_steps", []),
                "participation_summary": e["participation_summary"],
                "extracted_tags": audit.get("extracted_tags", []),
                "dropped_rules": audit.get("dropped_rules", []),
                "reason": ("태그형 참여 방법만 있음 — 공식페이지 재확인 필요" if tag_only
                           else "핵심 행동·부담이 빠진 축약 요약 — 공식페이지 재확인 필요"
                           if overcompressed
                           else "행동 표현 없음 — 공식페이지 재확인 필요"),
            })
    audit_dir = ROOT / "audit"
    audit_dir.mkdir(parents=True, exist_ok=True)
    (audit_dir / "participation-p1.json").write_text(
        json.dumps({"count": len(p1), "items": p1}, ensure_ascii=False, indent=1),
        encoding="utf-8")
    md = ["# 참여 방법 P1 (행동 표현 없음·태그형 요약)", "",
          f"총 {len(p1)}건. 임의로 참여 방법을 만들지 않았으며 공식페이지 재확인이 필요하다.", ""]
    for item in p1:
        md += [f"- **{item['organizer']} | {item['title']}**",
               f"  - 원본: {' / '.join(item['original_steps']) or '(없음)'}",
               f"  - 공식: {item['official_url']}"]
    (audit_dir / "participation-p1.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    (audit_dir / "feature-candidates.json").write_text(
        json.dumps({"count": len(feature_candidates),
                    "min_event_count": 3,
                    "items": feature_candidates}, ensure_ascii=False, indent=1),
        encoding="utf-8")
    fc_md = ["# 자동 추출 특징 후보", "",
             f"총 {len(feature_candidates)}종. 기존 고정 특징으로 설명되지 않고 "
             "3개 이상 이벤트에 반복 등장한 키워드·조건이다. "
             "각 이벤트의 feature_candidates로 포함돼 누적 학습 대상이 된다.", ""]
    for item in feature_candidates:
        fc_md.append(f"- **{item['label']}** ({item['event_count']}건)")
        for ex in item["examples"][:3]:
            fc_md.append(f"  - {ex['organizer']} | {ex['title']}")
    (audit_dir / "feature-candidates.md").write_text(
        "\n".join(fc_md) + "\n", encoding="utf-8")
    out_json = ROOT / "public/data/events.json"
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(
        {"source": source, "count": len(events), "events": events},
        ensure_ascii=False, indent=1), encoding="utf-8")
    write_seed_sql(events, ROOT / "supabase/seed.sql")
    print(f"{source}: 원본 {len(rows)}건 → 중복 제거 후 {len(events)}건")
    print(f"  참여 방법 문장 {sum(len(e['participation_summary']) for e in events)}개, "
          f"사전조건 태그 {sum(len(e['prerequisite_tags']) for e in events)}개"
          f"({sum(bool(e['prerequisite_tags']) for e in events)}건), P1 {len(p1)}건")
    print(f"  {out_json}")
    print(f"  {ROOT / 'supabase/seed.sql'}")
    print(f"  특징 후보 {len(feature_candidates)}종, "
          f"후보가 붙은 이벤트 {sum(bool(e['feature_candidates']) for e in events)}건")
    print(f"  {audit_dir / 'participation-p1.md'}")
    print(f"  {audit_dir / 'feature-candidates.md'}")

if __name__ == "__main__":
    main()
