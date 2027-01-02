#!/usr/bin/env bash
# Keeps the log store from growing without end: Logflare on Postgres has no retention of its own, and the
# _analytics.log_events_<source> tables of the _supabase database only get longer.
#
# Gateway access logs are kept GATEWAY_RETENTION_DAYS (7), every other source DEFAULT_RETENTION_DAYS (30), and the
# sources in KEEP_SOURCES are never deleted. The default keeps gotrue.logs.prod: older login records (time, client
# address, user, action) may exist only there, and how long they must be kept is the operator's legal duty. Deleting
# them needs an explicit KEEP_SOURCES=none, or another list without that source.
#
# Deleting is heavy I/O, so it goes in batches, waits while the machine is busy and stops after MAX_MINUTES. Retention
# is incremental: what one run leaves, the next one deletes. A plain VACUUM follows; VACUUM FULL would lock the table
# and rewrite it. The disk use stops growing rather than shrinking.
#
# Connects with the PG* environment variables. DRY_RUN=1 only reports.
set -uo pipefail

GATEWAY_SOURCE="cloudflare.logs.prod"
GATEWAY_DAYS="${GATEWAY_RETENTION_DAYS:-7}"
DEFAULT_DAYS="${DEFAULT_RETENTION_DAYS:-30}"
KEEP_SOURCES="${KEEP_SOURCES:-gotrue.logs.prod}"
[ "$KEEP_SOURCES" = "none" ] && KEEP_SOURCES=""
BATCH="${BATCH:-20000}"
MAX_ROUNDS="${MAX_ROUNDS:-5000}"
DRY_RUN="${DRY_RUN:-0}"
SLEEP_BETWEEN="${SLEEP_BETWEEN:-3}"
MAX_LOAD_PER_CPU="${MAX_LOAD_PER_CPU:-2}"
MAX_SECONDS="${MAX_SECONDS:-$(( ${MAX_MINUTES:-45} * 60 ))}"
STATE_DIR="${STATE_DIR:-/var/lib/gugu-log-retention}"   # per table: everything before this time is gone
WINDOW_SECONDS="${WINDOW_SECONDS:-3600}"                # first time window; it adapts, up to one day
LOOKBACK_DAYS="${LOOKBACK_DAYS:-180}"

CORES="$(nproc 2>/dev/null || echo 2)"
[ "$DRY_RUN" = "1" ] || mkdir -p "$STATE_DIR"
STARTED_AT="$(date +%s)"

q() { psql -X -v ON_ERROR_STOP=1 -d _supabase -tAc "$1"; }

# Waits up to 5 minutes for the load to drop; 1 if it does not.
wait_for_calm() {
  i=0
  while [ "$i" -lt 10 ]; do
    load1="$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)"
    over="$(awk -v l="$load1" -v c="$CORES" -v m="$MAX_LOAD_PER_CPU" 'BEGIN{print (l > c*m) ? 1 : 0}')"
    [ "$over" = "0" ] && return 0
    [ "$i" = "0" ] && echo "    load $load1 on $CORES cores, waiting"
    sleep 30
    i=$((i + 1))
  done
  echo "    the machine stays busy; the rest is left for the next run" >&2
  return 1
}

elapsed_sec() { echo "$(( $(date +%s) - STARTED_AT ))"; }
out_of_time() { [ "$(elapsed_sec)" -ge "$MAX_SECONDS" ]; }
remaining_sec() { echo "$(( MAX_SECONDS - $(elapsed_sec) ))"; }
retention_for() { [ "$1" = "$GATEWAY_SOURCE" ] && echo "$GATEWAY_DAYS" || echo "$DEFAULT_DAYS"; }

echo "=== $(date -u '+%F %T UTC') log retention: $GATEWAY_SOURCE ${GATEWAY_DAYS}d, others ${DEFAULT_DAYS}d, dry run $DRY_RUN ==="

# Smallest first, each with its share of the time left, so that one large table never starves the others.
tables=$(q "select t.table_name || '|' || coalesce(s.name, '<unregistered>')
            from information_schema.tables t
            left join _analytics.sources s
              on t.table_name = 'log_events_' || replace(s.token::text, '-', '_')
            where t.table_schema = '_analytics' and t.table_name like 'log_events_%'
            order by pg_total_relation_size(('_analytics.\"' || t.table_name || '\"')::regclass) asc;")
# Nothing found is a failure, not a clean log store.
[ -z "$tables" ] && { echo "No _analytics.log_events_* table found: wrong database, or the log store has not started yet." >&2; exit 1; }

# The planner's estimate: counting a large table is itself heavy.
est_rows() { q "select coalesce(reltuples,-1)::bigint from pg_class where oid='_analytics.\"$1\"'::regclass;"; }

tables_left=$(printf '%s\n' "$tables" | grep -c .)
stopped_early=0
failed=0

while IFS='|' read -r t src; do
  [ -z "$t" ] && continue
  days="$(retention_for "$src")"
  case ",$KEEP_SOURCES," in
    *",$src,"*)
      echo "  $src ($t) is in KEEP_SOURCES: nothing deleted"
      tables_left=$((tables_left - 1))
      continue ;;
  esac

  if [ "$DRY_RUN" = "1" ]; then
    n=$(q "select count(*) from _analytics.\"$t\" where timestamp < now() - interval '$days days';")
    echo "  [dry run] $src ($t) keeps ${days}d: $n rows are older, about $(est_rows "$t") in all"
    tables_left=$((tables_left - 1))
    continue
  fi

  rem="$(remaining_sec)"
  if [ "$stopped_early" = "1" ] || [ "$rem" -le 0 ]; then
    echo "  $src ($t): not reached in this run"
    stopped_early=1
    tables_left=$((tables_left - 1))
    continue
  fi
  slice=$(( rem / tables_left ))
  [ "$slice" -lt 1 ] && slice=1
  table_deadline=$(( $(date +%s) + slice ))

  rounds=0
  hit_table_limit=0
  # Moves through time windows instead of taking the first rows of the table every time: the table has a BRIN index, and
  # until a VACUUM every batch would scan the rows the earlier ones deleted.
  cutoff="$(q "select (now() - interval '$days days')::timestamp;")" || { echo "  !! $t: no cutoff" >&2; hit_table_limit=1; failed=1; cutoff=""; }
  state="$STATE_DIR/$t.lo"
  lo=""
  if [ -n "$cutoff" ]; then
    lo="$(cat "$state" 2>/dev/null)"
    if [ -z "$lo" ]; then
      # The smallest value ANALYZE sampled, with a week to spare; without statistics, LOOKBACK_DAYS before the cutoff.
      lo="$(q "select coalesce(least((select (histogram_bounds::text::text[])[1]::timestamp from pg_stats
                where schemaname='_analytics' and tablename='$t' and attname='timestamp'), '$cutoff'::timestamp)
                - interval '7 days', '$cutoff'::timestamp - interval '$LOOKBACK_DAYS days');")" || { echo "  !! $t: no start" >&2; hit_table_limit=1; failed=1; lo=""; }
    fi
  fi
  window="$WINDOW_SECONDS"
  lo0="$lo"
  while [ -n "$cutoff" ] && [ -n "$lo" ]; do
    done_table="$(q "select '$lo'::timestamp >= '$cutoff'::timestamp;")" || { echo "  !! $t: cannot compare times" >&2; hit_table_limit=1; failed=1; break; }
    if [ "$done_table" = "t" ]; then
      # Rows older than where this run started (the start was guessed too late): begin there next time.
      if ! older=$(q "select min(timestamp) from _analytics.\"$t\" where timestamp < '$lo0';"); then
        echo "  !! $t: cannot look for older rows" >&2
        hit_table_limit=1
        failed=1
      elif [ -n "$older" ]; then
        q "select least('$older'::timestamp, '$cutoff'::timestamp - interval '$LOOKBACK_DAYS days');" > "$state.tmp" && mv "$state.tmp" "$state"
        echo "  $t has rows before $lo0; the next run starts at $(cat "$state")"
        hit_table_limit=1
      fi
      break
    fi
    if out_of_time; then
      echo "  out of time; the next run continues at $lo"
      stopped_early=1
      break
    fi
    if [ "$(date +%s)" -ge "$table_deadline" ]; then
      echo "  $t used its ${slice}s; now at $lo"
      hit_table_limit=1
      break
    fi
    if ! wait_for_calm; then
      stopped_early=1
      break
    fi
    rounds=$((rounds + 1))
    if [ "$rounds" -gt "$MAX_ROUNDS" ]; then
      echo "  !! $t: not done after $MAX_ROUNDS batches" >&2
      hit_table_limit=1
      failed=1
      break
    fi
    hi="$(q "select least('$lo'::timestamp + interval '$window seconds', '$cutoff'::timestamp);")" || { echo "  !! $t: no window" >&2; hit_table_limit=1; failed=1; break; }
    # A failed delete is not an empty window.
    if ! n=$(q "with d as (delete from _analytics.\"$t\" where ctid = any(array(
                  select ctid from _analytics.\"$t\" where timestamp >= '$lo' and timestamp < '$hi' limit $BATCH))
                returning 1) select count(*) from d;"); then
      echo "  !! $t: delete failed at $lo" >&2
      hit_table_limit=1
      failed=1
      break
    fi
    if [ "$n" -lt "$BATCH" ]; then
      lo="$hi"
      echo "$lo" > "$state.tmp" && mv "$state.tmp" "$state"
      if [ "$n" -lt $(( BATCH / 4 )) ] && [ "$window" -lt 86400 ]; then window=$(( window * 2 )); fi
      [ "$window" -gt 86400 ] && window=86400
    elif [ "$window" -gt 60 ]; then
      window=$(( window / 2 ))
    fi
    sleep "$SLEEP_BETWEEN"
  done

  echo "  $src ($t) keeps ${days}d: $rounds batches, about $(est_rows "$t") rows left"
  # Only a table that is done: VACUUM is heavy too.
  if [ "$rounds" -gt 0 ] && [ "$stopped_early" = "0" ] && [ "$hit_table_limit" = "0" ]; then
    wait_for_calm && q "VACUUM (ANALYZE) _analytics.\"$t\";" >/dev/null
  fi
  tables_left=$((tables_left - 1))
done <<END
$tables
END

[ "$failed" = "1" ] && { echo "This run had failures, see the !! lines." >&2; exit 1; }
exit 0
