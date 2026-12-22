function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replaceAll('\\', '/')
}

export function matchesProject(query: string, name: string, path: string): boolean {
  const terms = normalize(query).trim().split(/\s+/)
  const haystack = normalize(name + ' ' + path)
  return terms.every(term => haystack.includes(term))
}
