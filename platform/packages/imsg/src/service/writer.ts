export function bufferedWriter(write: (bytes: Uint8Array) => number) {
  const queue: Uint8Array[] = [];
  let offset = 0;

  function flush(): void {
    while (queue.length) {
      const bytes = queue[0]!.subarray(offset);
      const written = write(bytes);
      if (written < 0) {
        queue.length = 0;
        offset = 0;
        return;
      }
      offset += written;
      if (written < bytes.byteLength) return;
      queue.shift();
      offset = 0;
    }
  }

  return {
    push(text: string) {
      queue.push(Buffer.from(text));
      flush();
    },
    flush,
  };
}
