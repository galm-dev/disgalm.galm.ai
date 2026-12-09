// Browser request body, streamed up to the limit. req.text() and req.json()
// read everything before checking size; here a declared content-length above
// the limit is rejected without reading, and reading stops at the first chunk
// over the limit. null means too large.
export async function lerCorpo(req, max) {
  if (Number(req.headers.get('content-length')) > max) return null
  if (!req.body) return ''
  const reader = req.body.getReader()
  const partes = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      reader.cancel().catch(() => {})
      return null
    }
    partes.push(value)
  }
  const bytes = new Uint8Array(total)
  let pos = 0
  for (const p of partes) { bytes.set(p, pos); pos += p.byteLength }
  return new TextDecoder().decode(bytes)
}
