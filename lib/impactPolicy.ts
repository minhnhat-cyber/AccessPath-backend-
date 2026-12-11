type Group = 'wheelchair' | 'vision' | 'mobility'
type Vote = { inactive?: boolean; reporterId: string; reportedGroups?: Group[]; impacts: Record<Group, string> }

// Reports are newest first. A partial edit replaces only the groups it covers.
export function currentVotes<T extends Vote>(reports: T[], group: Group): T[] {
  const seen = new Set<string>()
  return reports.filter(report => {
    if (report.inactive || seen.has(report.reporterId) || (report.reportedGroups && !report.reportedGroups.includes(group))) return false
    seen.add(report.reporterId)
    return true
  })
}

export function blockerVotes(reports: Vote[], group: Group): number {
  return currentVotes(reports, group).filter(report => report.impacts[group] === 'impassable').length
}
