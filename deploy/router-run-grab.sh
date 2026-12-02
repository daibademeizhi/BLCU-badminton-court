#!/bin/sh
# run-grab.sh — 由 crond 在 07:45 调用，抢「放场当天能订的最后一天」（T+2）的羽毛球场地
#
# 这是正式版（真实下单）。演练请手动执行：
#   /root/blcu/run-grab.sh --dry-run
#
# 时间线（08:00 放场）：
#   07:45 启动 → 先续一次 token → grab.js 预热 → 待命到 07:59:58.8 → 开冲
#   待命期间 grab.js 自己会按需续 token（token 寿命 40 分钟）
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export NODE_OPTIONS=--max-old-space-size=192
ROOT=/root/blcu
cd "$ROOT" || exit 1

DRY=""
# ★ 目标日期用「服务端今天 + 2」（T+2），由 grab.js 的 --rel 计算，不写死日期：
#   - 写死日期 → 第二天就跑偏到已经过期的日期上；
#   - 交给 config.yaml 的 target.date → 它是「窗口最后一天」，放场后窗口滚动时会指到还没放场的
#     T+3 去；--rel 2 则始终精确指向「今天 08:00 刚放出来的那一天」。
#   学校规则是每天 08:00 放号、只能订 T+0 ~ T+2，所以 REL_DAYS 固定 2。
# ⚠ 注意：--rel 只有在 grab.js 的日期优先级（--date > --rel > config.target.date > 窗口末）里
#   排在 config.target.date **前面**时才有效。2026-10-11 的事故就是反过来的：--rel 被 config
#   里的固定日期盖掉，连续两天都在抢同一个日期，窗口一滚就静默地一次都抢不到。
#   所以 config.yaml 的 target.date 必须留空字符串 —— 别在那里写日期。
REL_DAYS="${REL_DAYS:-2}"
DATE_VAL=""
for a in "$@"; do
  case "$a" in
    --dry-run)  DRY="--dry-run" ;;
    --date=*)   DATE_VAL="${a#--date=}" ;;
    --rel=*)    REL_DAYS="${a#--rel=}" ;;
  esac
done
# 显式 --date= 优先；否则用 --rel（默认 T+2）
if [ -n "$DATE_VAL" ]; then
  DATE_ARG="--date $DATE_VAL"
else
  DATE_ARG="--rel $REL_DAYS"
fi

# ── ★ 定时抢的「时段模式」（菜单里的「定时抢设置」写的就是这个文件）──────────
#   data/timed.txt 一行二选一：
#     priority             → 按 data/priority.txt 的顺序试（严格模式：都不行就空手，不兜底）
#     window 18:00-20:00   → 只抢这一段（严格模式：这一段没有就收手，不偷偷去抢别的时间）
#   文件不存在 / 内容为空 → 什么都不覆盖，照 config.yaml 的 target.hourPriority
#   ★ 2026-11-11 起一律带 --strict：优先级全落空时**不会**再兜底抢当天其它空档。
#     事故：07:45 主任务被平台 500 打死，08:30 的兜底脚本就把仅剩的 08:00-10:00 买了下来。
#   为什么放文件而不是改 config.yaml：这是「明天有课换个顺序」这种临时意愿，
#   用脚本回写充满注释的 config.yaml 风险太大（写坏一次就是一整晚抢不到）。
TIME_ARGS=""
TIME_NOTE="config 里的偏好"
if [ -f "$ROOT/data/timed.txt" ]; then
  TM=$(head -n 1 "$ROOT/data/timed.txt" | tr -d '\r')
  case "$TM" in
    priority*)
      if [ -f "$ROOT/data/priority.txt" ]; then
        PRIO=$(tr -d '\r' < "$ROOT/data/priority.txt" | awk 'NF { printf "%s%s", sep, $0; sep = "," }')
        if [ -n "$PRIO" ]; then
          TIME_ARGS="--priority $PRIO"
          TIME_NOTE="按优先级顺序：$PRIO"
        fi
      fi
      ;;
    window*)
      W=$(echo "$TM" | sed 's/^window[[:space:]]*//')
      if [ -n "$W" ]; then
        TIME_ARGS="--window $W"
        TIME_NOTE="只抢 ${W}（严格模式）"
      fi
      ;;
  esac
fi

# ── ★ 「这一次的临时优先级」（菜单主页 [1] 开抢 时选「这一次」）──────────────
#   data/mode.txt          一行：default | once
#   data/once-priority.txt 一行一段，按顺序试
#   mode=once 时压过 timed.txt；下一次定时抢成功后会由本脚本自动清回 default。
if [ -f "$ROOT/data/mode.txt" ] && [ "$(head -n 1 "$ROOT/data/mode.txt" | tr -d '\r')" = "once" ] \
   && [ -f "$ROOT/data/once-priority.txt" ]; then
  ONCE=$(tr -d '\r' < "$ROOT/data/once-priority.txt" | awk 'NF { printf "%s%s", sep, $0; sep = "," }')
  if [ -n "$ONCE" ]; then
    TIME_ARGS="--priority $ONCE"
    TIME_NOTE="这一次的优先级：$ONCE（严格模式）"
  fi
fi

TS=$(date +%Y%m%d-%H%M%S)
LOG="$ROOT/logs/cron-$TS.log"
LOCK="$ROOT/data/grab.lock"

# 原子锁：mkdir 在 POSIX 上是原子的。若已有锁且持有者进程还活着 → 让位，避免重复下单。
if mkdir "$LOCK" 2>/dev/null; then
  echo $$ > "$LOCK/pid"
  trap 'rm -rf "$LOCK"' EXIT INT TERM HUP
else
  HOLD=$(cat "$LOCK/pid" 2>/dev/null || echo '')
  if [ -n "$HOLD" ] && kill -0 "$HOLD" 2>/dev/null; then
    echo "=== $TS 已有抢场进程（pid=$HOLD）在跑，本次退出 ===" >> "$ROOT/logs/cron-skip.log"
    exit 0
  fi
  # 陈旧锁（进程已死）→ 抢占
  rm -rf "$LOCK"
  if ! mkdir "$LOCK" 2>/dev/null; then
    echo "=== $TS 抢锁失败，本次退出 ===" >> "$ROOT/logs/cron-skip.log"
    exit 0
  fi
  echo $$ > "$LOCK/pid"
  trap 'rm -rf "$LOCK"' EXIT INT TERM HUP
fi

RC=0
{
  echo "=== $TS 启动 (dry=$DRY ${DATE_ARG:-（用 config 的 target.date）}) ==="
  echo "时段模式：$TIME_NOTE"
  echo "node: $(node -v 2>&1)  时钟: $(date)"
  echo "--- 续 token ---"
  node src/login.js --renew 2>&1 | tail -12
  echo "--- 抢场 ---"
  # --post-watch 10：放场后 10 分钟内继续低频盯（20 秒一次），有人退场就能立刻补位，
  #   不用再等 28 分钟后的兜底脚本。
  node src/grab.js $DATE_ARG --expect 08:00-09:00 $TIME_ARGS --strict --post-watch 10 $DRY 2>&1
  RC=$?
  echo "=== 抢场结束 rc=$RC ==="
} >> "$LOG" 2>&1

# ── 抢到了就自动关掉定时抢场（2026-11-11 用户要求）────────────────────────
#   原话：「可以在完成一次抢场后自动关闭，不进行第二天的抢场」。
#   只认「status=SUCCESS 且 targetDate 等于今天该抢的那天」，旧目标日的残留记录不算数。
if [ -z "$DRY" ] && [ "$RC" -eq 0 ]; then
  if [ -n "$DATE_VAL" ]; then
    EXP="$DATE_VAL"
  else
    EXP="$(node -e 'const d=new Date(Date.now()+Number(process.argv[1])*864e5+8*3600e3);console.log(d.toISOString().slice(0,10))' "$REL_DAYS" 2>/dev/null)"
  fi
  # ★ 必须「真付完款」才算抢到（2026-11-12 事故：16:00-18:00 锁场成功、自动支付失败，
  #   订单 134799 停在待支付、场地被占着，可脚本却按 SUCCESS 把定时任务关了 ——
  #   结果第二天没人跑，用户也以为是没抢到）。
  OK="$(node -e '
  try {
    const r = JSON.parse(require("fs").readFileSync("data/last-result.json", "utf8"));
    const sameDay = r.status === "SUCCESS" && String(r.targetDate) === process.argv[1];
    const paid = r.paid === true;
    console.log(sameDay && paid ? "yes" : (sameDay ? "unpaid" : "no"));
  } catch (e) { console.log("no"); }
  ' "$EXP" 2>/dev/null)"
  if [ "$OK" = "yes" ]; then
    sh "$ROOT/toggle.sh" off >/dev/null 2>&1 && \
      echo "=== 已抢到并付完款 —— 自动关掉定时抢场：明天 07:45 不会再自己跑 ===" >> "$LOG"
    node state.js mode-set default >/dev/null 2>&1
  elif [ "$OK" = "unpaid" ]; then
    echo "=== ⚠ 场地锁到了但没付款（订单可能被自动释放）—— 定时任务保持开启，别再错过明天的 ===" >> "$LOG"
  fi
fi
cp -f "$LOG" /tmp/blcu-last.log 2>/dev/null
ln -sf "$LOG" "$ROOT/logs/cron-last.log" 2>/dev/null
# 只保留最近 20 份，避免撑爆 overlay
ls -1t "$ROOT"/logs/cron-*.log 2>/dev/null | tail -n +21 | while read -r f; do rm -f "$f"; done
