/** How many bytes the transaction at `start` takes up, for cutting a raw block into its transactions. */
export function transactionLength(block: Uint8Array, start: number): number {
  const view = new DataView(block.buffer, block.byteOffset);
  let at = start + 4;
  const varint = () => {
    const first = block[at++]!;
    if (first < 0xfd) return first;
    const size = first === 0xfd ? 2 : 4;
    const value = size === 2 ? view.getUint16(at, true) : view.getUint32(at, true);
    at += size;
    return value;
  };
  const segwit = block[at] === 0;
  if (segwit) at += 2;
  const inputs = varint();
  for (let i = 0; i < inputs; i++) {
    at += 36;
    const script = varint();
    at += script + 4;
  }
  for (let outputs = varint(); outputs > 0; outputs--) {
    at += 8;
    const script = varint();
    at += script;
  }
  for (let i = 0; segwit && i < inputs; i++) {
    for (let items = varint(); items > 0; items--) {
      const item = varint();
      at += item;
    }
  }
  return at + 4 - start;
}
