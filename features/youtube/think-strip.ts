/**
 * Streaming filter that removes <think>…</think> reasoning blocks from model
 * output, even when a tag is split across chunks. Feed chunks to push(); call
 * flush() at the end of the stream.
 */
const OPEN = '<think>';
const CLOSE = '</think>';

export function createThinkStripper() {
  let buf = '';
  let inThink = false;

  // Longest suffix of `s` that is a proper prefix of `tag` (a possibly split tag).
  const partial = (s: string, tag: string): number => {
    for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) {
      if (tag.startsWith(s.slice(s.length - n))) return n;
    }
    return 0;
  };

  return {
    push(chunk: string): string {
      buf += chunk;
      let out = '';
      while (true) {
        if (inThink) {
          const end = buf.indexOf(CLOSE);
          if (end === -1) {
            buf = buf.slice(buf.length - partial(buf, CLOSE));
            return out;
          }
          buf = buf.slice(end + CLOSE.length).replace(/^\s+/, '');
          inThink = false;
        } else {
          const start = buf.indexOf(OPEN);
          if (start === -1) {
            const keep = partial(buf, OPEN);
            out += buf.slice(0, buf.length - keep);
            buf = buf.slice(buf.length - keep);
            return out;
          }
          out += buf.slice(0, start);
          buf = buf.slice(start + OPEN.length);
          inThink = true;
        }
      }
    },
    flush(): string {
      const rest = inThink ? '' : buf;
      buf = '';
      return rest;
    },
  };
}
