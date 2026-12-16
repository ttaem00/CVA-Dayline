// Local annual recap, including a calendar reopened after an interruption.
const anchor = document.querySelector('#calendar-guidance, .studio-workbench-head');
const local = location.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
if (anchor && local && new URLSearchParams(location.search).get('widget') !== '1' &&
    !document.querySelector('meta[name="dayline-data-mode"][content="static-json"]')) showCollection(anchor);

function showCollection(anchor) {
  const panel = document.createElement('details');
  panel.className = 'youtube-collection';
  panel.hidden = true;
  const summary = document.createElement('summary');
  const title = document.createElement('strong');
  const phase = document.createElement('span');
  const scope = document.createElement('p');
  const note = document.createElement('p');
  summary.append(title, phase);
  const resume = document.createElement('button');
  resume.type = 'button';
  resume.textContent = '수집 이어가기';
  resume.hidden = true;
  phase.setAttribute('role','status');
  panel.append(summary, scope, note, resume);
  anchor.after(panel);

  const kst = new Intl.DateTimeFormat('ko-KR', {
    month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23', timeZone:'Asia/Seoul',
  });
  let timer, resumeId, loading = false;
  resume.addEventListener('click', async () => {
    if (loading || !resumeId) return;
    clearTimeout(timer);
    loading = true;
    resume.disabled = true;
    try {
      const session = await fetch('/api/studio/session',{cache:'no-store',signal:AbortSignal.timeout(5000)});
      if (!session.ok) throw new Error();
      const {csrfToken} = await session.json();
      const result = await fetch('/api/studio/youtube-resume',{
        method:'POST',headers:{'Content-Type':'application/json','x-dayline-studio-token':csrfToken},
        body:JSON.stringify({resumeId}),signal:AbortSignal.timeout(5000),
      });
      if (!result.ok && result.status !== 409) throw new Error();
      summary.focus({preventScroll:true});
    } catch {
      phase.textContent = '수집 상태 확인 필요';
      note.textContent = '달력 서버에 연결할 수 없습니다. 잠시 후 다시 확인해 주세요.';
      timer = setTimeout(refresh,5000);
      return;
    } finally {
      loading = false;
      resume.disabled = false;
    }
    refresh();
  });
  async function refresh() {
    clearTimeout(timer);
    if (document.hidden || loading) return;
    loading = true;
    let delay = 60000;
    try {
      const response = await fetch('/api/studio/youtube-progress', {cache:'no-store', signal:AbortSignal.timeout(5000)});
      if (!response.ok) throw new Error('PROGRESS_UNAVAILABLE');
      const state = await response.json();
      if (!state) {
        panel.hidden = true;
        return;
      }
      const {status, total, edits, replays, shorts, from, end, pendingDates} = state;
      const due = Date.parse(state.nextAt);
      title.textContent = '유튜브 ' + total + '편 저장';
      const counts = [edits && '편집본 ' + edits + '편', replays && '다시보기 ' + replays + '편', shorts && '쇼츠 ' + shorts + '편'];
      scope.textContent = [from + ' – ' + end,...counts].filter(Boolean).join(' · ');
      const step = state.stage === 'captions' ? '자막' : '목록';
      resumeId = state.resumeId;
      resume.hidden = !resumeId;
      if (resumeId) {
        phase.textContent = state.resumeFailed ? '재개 실패 · 다시 시도' : '수집 중단 · 이어가기';
        note.textContent = (due > Date.now() ? kst.format(due) + ' 이후에 ' : '') +
          '저장한 지점부터 이어갑니다. 수집 중에는 달력 앱을 종료하지 마세요.';
      } else if (status === 'waiting' || status === 'collecting' || state.inApp) {
        phase.textContent = status === 'waiting' && due > Date.now()
          ? kst.format(due).replace(/(\d+)\. (\d+)\./,'$1/$2') + ' 이후 재개' : step + ' 확인 중';
        const reason = state.feedOnly ? '최근 피드만 확인했습니다.' : state.partial ? '일부 목록은 다시 확인합니다.' :
          pendingDates ? '게시일 확인 대기 ' + pendingDates + '편 (기간 밖 영상 포함 가능)' : '';
        const gap = state.recheckList ? '목록에서 빠진 ' + state.recheckList + '편은 다음 갱신 때 다시 확인합니다.' : '';
        note.textContent = [reason,gap,'수집을 시작한 앱이나 터미널을 열어 두세요.'].filter(Boolean).join(' · ');
      } else {
        const complete = status === 'complete' && state.listChecked;
        phase.textContent = complete ? '공개 목록 확인 완료' : '수집 확인 필요';
        const gaps = [
          state.missingFromList && '공개 목록에서 두 차례 확인되지 않은 영상 ' + state.missingFromList + '편',
          state.missingFromWatch && '목록에 있지만 두 차례 열리지 않은 영상 ' + state.missingFromWatch + '편',
        ].filter(Boolean).join(' · ');
        const result = gaps ? gaps + '을 제외하고 저장했습니다.'
          : complete ? '비공개 영상과 게시일이 확인되지 않은 영상은 제외합니다.'
          : '저장한 영상은 유지됩니다. 수집을 시작한 앱에서 진행 기록을 확인해 주세요.';
        const review = state.editsToReview ? '편집본 ' + state.editsToReview + '편의 원방송 후보는 달력을 만든 AI에 추가 검토를 요청할 수 있어요.' : '';
        note.textContent = [result,review].filter(Boolean).join(' ');
        if (status !== 'failed') delay = 0;
      }
      panel.hidden = false;
    } catch {
      if (!panel.hidden) {
        phase.textContent = '수집 창 연결 확인 필요';
        note.textContent = '마지막으로 확인한 저장 수입니다. 수집을 시작한 터미널을 닫았다면 같은 폴더에서 처음 명령을 다시 실행하고 새 달력 주소를 여세요.';
      }
    } finally {
      loading = false;
      if (delay && !document.hidden) timer = setTimeout(refresh,delay);
    }
  }
  document.addEventListener('visibilitychange',refresh);
  refresh();
}

