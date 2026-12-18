// share.js — share files with the Android share sheet (e.g. straight into the Claude app),
// or download them as a fallback.
//
// Note: Chrome on Android only allows sharing certain file types. CSV and TXT are allowed,
// JSON is not — so if JSON is refused we share the summary as "...summary.json.txt"
// (same content). "Download" always gives the real .json file.

export function downloadFiles(files) {
  files.forEach((f, i) => {
    setTimeout(() => {
      const url = URL.createObjectURL(new Blob([f.text], { type: f.mime }));
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }, i * 400);
  });
}

/**
 * @param {{name:string,text:string,mime:string}[]} files
 * @returns {'shared'|'shared-as-txt'|'cancelled'|'needs-tap'|'downloaded'}
 */
export async function shareFiles(files, title) {
  const make = (renameJson) => files.map((f) => {
    if (renameJson && f.name.endsWith('.json')) return new File([f.text], f.name + '.txt', { type: 'text/plain' });
    return new File([f.text], f.name, { type: f.mime });
  });
  if (navigator.canShare) {
    for (const renameJson of [false, true]) {
      const list = make(renameJson);
      if (!navigator.canShare({ files: list })) continue;
      try {
        await navigator.share({ files: list, title });
        return renameJson ? 'shared-as-txt' : 'shared';
      } catch (e) {
        if (e.name === 'AbortError') return 'cancelled';
        if (e.name === 'NotAllowedError') return 'needs-tap'; // took too long after the tap; files are ready now
        throw e;
      }
    }
  }
  downloadFiles(files);
  return 'downloaded';
}
