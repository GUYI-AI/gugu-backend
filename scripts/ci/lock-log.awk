# The lock evidence of a failed integration run, from the database log: lock waits, deadlocks and lock timeouts, each
# with the DETAIL/STATEMENT/CONTEXT/HINT entries of the same process that follow it. Nothing else leaves the runner.
# An entry is its first line and the tab-indented lines after it.
# Followers are matched per process, so a line of another process in between does not cut them off.
function flush() { if (keep) print entry }
/^[^\t]/ {
  flush(); entry = $0; keep = 0
  pid = match($0, /\[[0-9]+\]/) ? substr($0, RSTART, RLENGTH) : ""
  if ($0 ~ /still waiting for|acquired [A-Za-z]+Lock on .* after|deadlock detected|due to lock timeout/) { keep = 1; open[pid] = 1 }
  else if (pid != "" && (pid in open) && $0 ~ /(DETAIL|STATEMENT|CONTEXT|HINT): /) keep = 1
  else delete open[pid]
  next
}
{ entry = entry "\n" $0 }
END { flush() }
