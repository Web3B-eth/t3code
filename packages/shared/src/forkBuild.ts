// Signed builds use depth-one checkouts, so the upstream commit must travel with the release.
const upstreamBase = "64fe9a63cd58";

export const isForkVersion = (version: string) => /^\d+\.\d+\.\d+-fork\.\d+$/.test(version);

export const forkRevision = (version: string, commit: string) =>
  isForkVersion(version) && /^[a-f0-9]{7,40}$/i.test(commit)
    ? `${upstreamBase}..${commit.slice(0, 12)}`
    : commit;
