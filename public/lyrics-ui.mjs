function activeLineAt(lines, seconds) {
  let first = 0;
  let last = lines.length;
  while (first < last) {
    const middle = (first + last) >>> 1;
    if (lines[middle].time <= seconds) first = middle + 1;
    else last = middle;
  }
  return first - 1;
}

export function createLyricsPanel({ audio, playerState, play, artwork, onOpen }) {
  const panel = document.getElementById('lyricsPanel');
  const backdrop = document.getElementById('lyricsBackdrop');
  const closeButton = document.getElementById('closeLyricsButton');
  const title = document.getElementById('lyricsTitle');
  const cover = document.getElementById('lyricsArtwork');
  const playButton = document.getElementById('playLyricsTrack');
  const status = document.getElementById('lyricsStatus');
  const content = document.getElementById('lyricsContent');
  let selected;
  let followPlayback = false;
  let opener;
  let request;
  let lines = [];
  let activeIndex = -1;

  function setStatus(message) {
    status.hidden = !message;
    status.textContent = message;
  }

  function update() {
    if (!selected || panel.hidden) return;
    const isCurrent = playerState.current === selected.id;
    const playing = isCurrent && playerState.playing;
    const label = playing ? '暂停' : isCurrent ? '播放' : '播放此曲';
    if (playButton.textContent !== label) playButton.textContent = label;
    playButton.disabled = isCurrent && playerState.loading;

    const index = isCurrent && audio.hasAttribute('src') ? activeLineAt(lines, audio.currentTime) : -1;
    if (index === activeIndex) return;
    const previous = content.children[activeIndex];
    if (previous) {
      previous.classList.remove('active');
      previous.removeAttribute('aria-current');
    }
    activeIndex = index;
    const line = content.children[index];
    if (!line) return;
    line.classList.add('active');
    line.setAttribute('aria-current', 'true');
    content.scrollTop = line.offsetTop - (content.clientHeight - line.offsetHeight) / 2;
  }

  async function show(track, { trigger, follow = playerState.current === track.id } = {}) {
    if (!track.local) return;
    if (trigger) opener = trigger;
    const opening = panel.hidden;
    if (opening) onOpen();
    followPlayback = follow;
    selected = track;
    title.textContent = track.title;
    cover.innerHTML = artwork(track);
    panel.hidden = false;
    backdrop.hidden = false;
    if (opening || trigger) closeButton.focus();
    request?.abort();
    lines = [];
    activeIndex = -1;
    content.replaceChildren();
    content.scrollTop = 0;
    setStatus('正在读取歌词…');
    update();

    const pending = new AbortController();
    request = pending;
    try {
      const response = await fetch(track.lyricsUrl, { signal: pending.signal });
      if (!response.ok) throw new Error('无法读取歌词');
      const result = await response.json();
      if (pending.signal.aborted) return;
      lines = Array.isArray(result.lines) ? result.lines : [];
      setStatus(result.text || lines.length ? '' : '这首歌没有内嵌歌词或同名 LRC 文件。');
      const fragment = document.createDocumentFragment();
      for (const line of lines) {
        const row = document.createElement('p');
        row.className = 'lyrics-line';
        row.textContent = line.text;
        fragment.appendChild(row);
      }
      if (result.text && !lines.length) {
        const plain = document.createElement('p');
        plain.className = 'lyrics-plain';
        plain.textContent = result.text;
        fragment.appendChild(plain);
      }
      content.appendChild(fragment);
      update();
    } catch {
      if (!pending.signal.aborted) setStatus('暂时无法读取这首歌的歌词。');
    }
  }

  function close(restoreFocus = true) {
    if (panel.hidden) return;
    request?.abort();
    panel.hidden = true;
    backdrop.hidden = true;
    selected = null;
    followPlayback = false;
    if (restoreFocus && opener?.isConnected) opener.focus();
    opener = null;
  }

  function followTrack(track) {
    if (panel.hidden || !followPlayback || selected?.id === track.id) return;
    if (track.local) show(track, { follow: true });
    else close(false);
  }

  closeButton.addEventListener('click', () => close());
  backdrop.addEventListener('click', () => close());
  playButton.addEventListener('click', () => {
    if (!selected) return;
    followPlayback = true;
    play(selected);
  });

  return { show, close, update, followTrack, displayedTrack: () => selected, isOpen: () => !panel.hidden };
}
