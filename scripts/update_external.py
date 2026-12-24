#!/usr/bin/env python3
"""매일 업데이트 결과를 외부 배포판 데이터로 변환·검증한다.

기본값은 변환·검증만 하고 push하지 않는다. 매일 cron에서는 Muse 공간·
관리자 DB 업데이트가 끝난 뒤 최신 getstate export를 넘기고 --push를 붙인다.
검증 오류가 있으면 push하지 않고 종료한다. 태그형 참여 방법 같은 경고는
audit/participation-p1.md에 남으며, 경고만으로는 배포를 막지 않는다.

예:
  python3 scripts/update_external.py --from-getstate /tmp/getstate.json
  python3 scripts/update_external.py --from-getstate /tmp/getstate.json --push
  python3 scripts/update_external.py --from-event-db ~/workspace/event-db --push
"""
import argparse
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEPLOY_PATHS = [
    "public/data/events.json",
    "supabase/seed.sql",
    "audit/participation-p1.json",
    "audit/participation-p1.md",
    "audit/feature-candidates.json",
    "audit/feature-candidates.md",
]


def run(cmd):
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=ROOT, check=True)


def main():
    ap = argparse.ArgumentParser()
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--from-getstate", help="Muse 공간 getstate export JSON 경로")
    src.add_argument("--from-event-db", help="event-db 디렉터리 경로")
    ap.add_argument("--push", action="store_true",
                    help="검증 통과 후 GitHub main에 push해 Cloudflare 자동 배포를 시작")
    ap.add_argument("--owner", default="2020pipeman")
    ap.add_argument("--repo", default="event_picker")
    ap.add_argument("--branch", default="main")
    args = ap.parse_args()

    convert = [sys.executable, "scripts/convert_seed.py"]
    if args.from_getstate:
        convert += ["--from-getstate", str(pathlib.Path(args.from_getstate).expanduser())]
    else:
        convert += ["--from-event-db", str(pathlib.Path(args.from_event_db).expanduser())]
    run(convert)
    # validate_seed.py는 오류가 있으면 exit 1이라 여기서 push 전에 멈춘다.
    run([sys.executable, "scripts/validate_seed.py"])

    if not args.push:
        print("변환·검증 완료. push하지 않았다. 배포 파일:", ", ".join(DEPLOY_PATHS))
        return

    with tempfile.NamedTemporaryFile("wb", delete=False) as f:
        f.write(("\0".join(DEPLOY_PATHS) + "\0").encode())
        paths_file = f.name
    run([
        "/opt/hatch/bin/github", "push-files",
        "--owner", args.owner, "--repo", args.repo, "--branch", args.branch,
        "--message", "Daily event data update",
        "--source-dir", str(ROOT), "--paths-file", paths_file,
    ])
    print("GitHub push 완료. Cloudflare 자동 배포가 시작된다.")


if __name__ == "__main__":
    main()
