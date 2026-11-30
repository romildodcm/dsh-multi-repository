// src/detect.ts
function isRepositoryUnit(gitEntryKind) {
  return gitEntryKind === "directory" || gitEntryKind === "file";
}
export {
  isRepositoryUnit
};
