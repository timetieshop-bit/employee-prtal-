<?php
// Outbound BROADCAST (press-1 voice-broadcast) — shared library.
//
// STRICTLY ISOLATED from the inbound ACD and from the progressive dialer:
//   • Its own tables (broadcast_*), its own registrar credentials
//     (broadcast_agents.ext/secret) — it never reads the inbound teams/SIP
//     schema, and never touches the inbound queue service.
//   • The outbound-service.js switch is the only thing that dials/plays/bridges;
//     the PHP here just stores campaigns/numbers/audio and hands the switch the
//     next number (claim+lock) and the routing/roster.
//
// Call flow a number goes through:
//   new/retry --(broadcast_next: claim+lock)--> dialing
//   dialing   --(broadcast_result)--> done | retry | dnc
// Each call writes a CDR row in broadcast_calls.

require_once __DIR__ . '/db.php';

// Seconds a number may stay 'dialing' before the stuck-lock reaper reclaims it.
// MUST be longer than any real call: a press-1 caller can sit on hold music for the
// full "hold for free agent" window (default 300s) plus the message/ring. At the old
// 180s a live call's number was reaped and DIALED AGAIN while still connected — a
// duplicate call to the same person. 900s is safely past the longest possible call.
if (!defined('BCAST_LOCK_TIMEOUT')) define('BCAST_LOCK_TIMEOUT', 900);
if (!defined('BCAST_ACTIVE_WINDOW')) define('BCAST_ACTIVE_WINDOW', 45); // sec since last heartbeat for an agent to count 'active'

// Where transcoded 8 kHz mono WAV messages live. Default is ONE level ABOVE the
// web root (…/account-home/broadcast_media), so the files are never fetchable over
// HTTP — only through dialer_service.php (service key) or audio_preview (admin).
// Override with the BCAST_MEDIA_DIR env var if your layout differs.
function bcast_media_dir() {
    $d = getenv('BCAST_MEDIA_DIR');
    if (!$d) $d = dirname(dirname(__DIR__)) . '/broadcast_media'; // parent of public_html
    if (!is_dir($d)) { @mkdir($d, 0770, true); }
    return rtrim($d, '/');
}

function bcast_ensure() {
    static $done = false; if ($done) return; $done = true;
    try {
        db()->exec('CREATE TABLE IF NOT EXISTS broadcast_settings (
            skey VARCHAR(48) PRIMARY KEY,
            sval TEXT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');

        db()->exec('CREATE TABLE IF NOT EXISTS broadcast_agents (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            user_id BIGINT NOT NULL UNIQUE,
            ext VARCHAR(16) NOT NULL,
            secret VARCHAR(64) NOT NULL,
            enabled TINYINT(1) NOT NULL DEFAULT 1,
            active TINYINT(1) NOT NULL DEFAULT 0,
            last_active_at DATETIME NULL,
            created_at DATETIME NOT NULL,
            UNIQUE KEY uq_ext (ext)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');

        db()->exec('CREATE TABLE IF NOT EXISTS broadcast_campaigns (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(120) NOT NULL,
            caller_id VARCHAR(32) NOT NULL DEFAULT "",
            audio_file VARCHAR(255) NOT NULL DEFAULT "",
            audio_ver INT NOT NULL DEFAULT 0,
            connect_key VARCHAR(2) NOT NULL DEFAULT "1",
            end_key VARCHAR(2) NOT NULL DEFAULT "2",
            dial_rate_sec INT NOT NULL DEFAULT 6,
            max_attempts INT NOT NULL DEFAULT 2,
            retry_minutes INT NOT NULL DEFAULT 120,
            require_agent TINYINT(1) NOT NULL DEFAULT 1,
            active TINYINT(1) NOT NULL DEFAULT 0,
            last_claim_at DATETIME NULL,
            created_at DATETIME NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');

        db()->exec('CREATE TABLE IF NOT EXISTS broadcast_numbers (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            campaign_id BIGINT NOT NULL,
            number VARCHAR(32) NOT NULL,
            name VARCHAR(160) NOT NULL DEFAULT "",
            data TEXT NULL,
            status VARCHAR(16) NOT NULL DEFAULT "new",
            attempts INT NOT NULL DEFAULT 0,
            result VARCHAR(24) NOT NULL DEFAULT "",
            disposition VARCHAR(32) NOT NULL DEFAULT "",
            pressed VARCHAR(2) NOT NULL DEFAULT "",
            locked_at DATETIME NULL,
            last_attempt_at DATETIME NULL,
            retry_at DATETIME NULL,
            created_at DATETIME NOT NULL,
            KEY idx_campaign_status (campaign_id, status),
            KEY idx_number (number)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');

        // Press-1 eligibility reuses the progressive dialer's per-user autodial flag.
        // Make sure the column exists even if the dialer lib never ran on this server.
        if (!db()->query("SHOW COLUMNS FROM users LIKE 'autodial'")->fetch()) {
            db()->exec('ALTER TABLE users ADD COLUMN autodial TINYINT(1) NOT NULL DEFAULT 0');
        }

        db()->exec('CREATE TABLE IF NOT EXISTS broadcast_calls (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            number_id BIGINT NOT NULL,
            campaign_id BIGINT NOT NULL,
            agent_id BIGINT NULL,
            number VARCHAR(32) NOT NULL,
            state VARCHAR(20) NOT NULL DEFAULT "",
            result VARCHAR(24) NOT NULL DEFAULT "",
            disposition VARCHAR(32) NOT NULL DEFAULT "",
            pressed VARCHAR(2) NOT NULL DEFAULT "",
            answered TINYINT(1) NOT NULL DEFAULT 0,
            duration_sec INT NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL,
            updated_at DATETIME NOT NULL,
            KEY idx_number (number_id), KEY idx_campaign (campaign_id), KEY idx_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
    } catch (Throwable $e) { /* ignore — may already exist */ }
}

// ---- settings (key/value) ----
function bcast_get($k, $default = '') {
    bcast_ensure();
    $st = db()->prepare('SELECT sval FROM broadcast_settings WHERE skey=?');
    $st->execute([$k]); $r = $st->fetch();
    return $r ? $r['sval'] : $default;
}
function bcast_set($k, $v) {
    bcast_ensure();
    db()->prepare('INSERT INTO broadcast_settings (skey,sval) VALUES (?,?)
                   ON DUPLICATE KEY UPDATE sval=VALUES(sval)')->execute([$k, (string)$v]);
}
function bcast_service_cfg() {
    return [
        'maxConcurrent'       => (int)bcast_get('max_concurrent', 2),
        'callsPerAgent'       => (int)bcast_get('calls_per_agent', 0),
        'dialPaceMs'          => (int)bcast_get('dial_pace_ms', 1300),
        'messagePlays'        => (int)bcast_get('message_plays', 2),
        'connectKey'          => (string)bcast_get('connect_key', '1'),
        'endKey'              => (string)bcast_get('end_key', '2'),
        'ringSeconds'         => (int)bcast_get('ring_seconds', 25),
        'noInputSeconds'      => (int)bcast_get('no_input_seconds', 8),
        'transferWaitSeconds' => (int)bcast_get('transfer_wait_seconds', 30),
        'dialTimeoutSeconds'  => (int)bcast_get('dial_timeout_seconds', 45),
        // Hold music played to a press-1 caller waiting for a free agent. The switch
        // fetches the file via ?what=hold_music and reloads when holdMusicVer changes.
        'holdMusic'           => bcast_get('hold_music', '') !== '' ? 'broadcast_hold.wav' : '',
        'holdMusicVer'        => (string)bcast_get('hold_music_ver', '0'),
    ];
}
// SignalWire trunk the switch originates through (admin enters once; the SAME
// SIP credential Phone 1 uses). Returns null when unconfigured.
function bcast_trunk() {
    $domain = trim(bcast_get('sw_domain', ''));
    $user   = trim(bcast_get('sw_user', ''));
    $pass   = (string)bcast_get('sw_password', '');
    if ($domain === '' || $user === '') return null;
    // For SignalWire the SIP host IS the domain, so the switch sends UDP SIP to the
    // domain:port. (An explicit sw_server override is still honoured if ever set.)
    $server = trim(bcast_get('sw_server', '')) ?: $domain;
    return [
        'server'   => $server,
        'port'     => (int)(bcast_get('sw_port', 5060) ?: 5060),
        'domain'   => $domain,
        'user'     => $user,
        'authUser' => trim(bcast_get('sw_authuser', '')) ?: $user,
        'password' => $pass,
    ];
}

// Dispositions the agent sets on a CONNECTED press-1 call (same set as the
// progressive dialer so the client UI is identical).
function bcast_dispositions() {
    return [
        'sale'           => ['label' => 'Sale',           'final' => true],
        'interested'     => ['label' => 'Interested',     'final' => true],
        'callback'       => ['label' => 'Callback',       'final' => false],
        'not_interested' => ['label' => 'Not interested', 'final' => true],
        'wrong_number'   => ['label' => 'Wrong number',   'final' => true],
        'dnc'            => ['label' => 'Do not call',    'final' => true],
        'other'          => ['label' => 'Other',          'final' => true],
    ];
}

function bcast_norm_phone($p) {
    $p = trim((string)$p);
    $plus = (strlen($p) && $p[0] === '+') ? '+' : '';
    $digits = preg_replace('/\D+/', '', $p);
    return $digits === '' ? '' : ($plus . $digits);
}

// Give a user their own outbound-line SIP identity on first use (ext in the 8000+
// range, kept distinct from inbound), stored in broadcast_agents. Idempotent.
function bcast_ensure_identity($userId) {
    bcast_ensure();
    $userId = (int)$userId;
    $st = db()->prepare('SELECT ext, secret FROM broadcast_agents WHERE user_id=?');
    $st->execute([$userId]); $row = $st->fetch();
    if ($row) return $row;
    $base = 8000 + $userId; $ext = (string)$base;
    for ($i = 0; $i < 2000; $i++) {
        $c = db()->prepare('SELECT 1 FROM broadcast_agents WHERE ext=?'); $c->execute([$ext]);
        if (!$c->fetch()) break; $ext = (string)($base + $i + 1);
    }
    $secret = bin2hex(random_bytes(12));
    db()->prepare('INSERT INTO broadcast_agents (user_id,ext,secret,enabled,active,created_at) VALUES (?,?,?,1,0,NOW())')
        ->execute([$userId, $ext, $secret]);
    return ['ext' => $ext, 'secret' => $secret];
}

// Agents eligible to receive a press-1 right now. Eligibility = the SAME
// "auto-dial" permission the progressive dialer uses (users.autodial), so there is
// no separate broadcast enable. Each eligible user gets an outbound SIP identity on
// demand; 'active' means they've toggled the dialer Active (heartbeat fresh).
function bcast_active_agents() {
    bcast_ensure();
    $rows = db()->query('SELECT u.id, COALESCE(u.full_name, u.username) AS name
                           FROM users u WHERE u.active=1 AND u.autodial=1')->fetchAll();
    $out = [];
    foreach ($rows as $u) {
        $id = bcast_ensure_identity((int)$u['id']);
        $a = db()->prepare('SELECT active, last_active_at FROM broadcast_agents WHERE user_id=?');
        $a->execute([(int)$u['id']]); $ar = $a->fetch();
        $active = $ar && (int)$ar['active'] === 1 && !empty($ar['last_active_at'])
                  && strtotime($ar['last_active_at']) > (time() - BCAST_ACTIVE_WINDOW);
        $out[] = ['ext' => $id['ext'], 'secret' => $id['secret'], 'user_id' => (int)$u['id'],
                  'name' => $u['name'], 'active' => (bool)$active];
    }
    return $out;
}
function bcast_has_active_agent() {
    foreach (bcast_active_agents() as $a) if ($a['active']) return true;
    return false;
}

// Live count of press-1 callers currently on hold (reported by the switch every 2s).
// Returns 0 if the switch hasn't reported recently (stale).
function bcast_live_waiting() {
    if ((int)bcast_get('live_at', 0) < time() - 10) return 0;
    return (int)bcast_get('live_waiting', 0);
}

// Reclaim numbers stuck 'dialing' past the lock timeout (switch crash/restart).
function bcast_reap_locks() {
    bcast_ensure();
    db()->prepare('UPDATE broadcast_numbers SET status="retry", locked_at=NULL
                   WHERE status="dialing" AND locked_at IS NOT NULL
                     AND locked_at < (NOW() - INTERVAL ? SECOND)')->execute([BCAST_LOCK_TIMEOUT]);
}

// Claim the next number to dial across all ACTIVE campaigns, honouring each
// campaign's dial_rate pacing and (optionally) requiring a live agent. Atomic
// UPDATE-claim guarded by status so the same number can't be dialed twice.
// Returns a claim array or null.
function bcast_claim_next() {
    bcast_ensure();
    bcast_reap_locks();

    // Pick an eligible active campaign whose pacing window has elapsed, with work left.
    $camps = db()->query(
        'SELECT * FROM broadcast_campaigns
          WHERE active=1
            AND (last_claim_at IS NULL OR last_claim_at <= (NOW() - INTERVAL dial_rate_sec SECOND))
          ORDER BY last_claim_at IS NULL DESC, last_claim_at ASC')->fetchAll();

    $haveAgent = null; // lazily computed once
    foreach ($camps as $camp) {
        if ((int)$camp['require_agent'] === 1) {
            if ($haveAgent === null) $haveAgent = bcast_has_active_agent();
            if (!$haveAgent) continue; // nobody to take a press-1 — don't broadcast yet
        }
        // Find one claimable number for this campaign.
        $sel = db()->prepare(
            'SELECT id FROM broadcast_numbers
              WHERE campaign_id=? AND (status="new" OR (status="retry" AND (retry_at IS NULL OR retry_at<=NOW())))
              ORDER BY id ASC LIMIT 1');
        $sel->execute([$camp['id']]);
        $row = $sel->fetch();
        if (!$row) continue;

        // Atomic claim guarded by status.
        $claim = db()->prepare(
            'UPDATE broadcast_numbers SET status="dialing", locked_at=NOW(), attempts=attempts+1, last_attempt_at=NOW()
              WHERE id=? AND (status="new" OR status="retry")');
        $claim->execute([$row['id']]);
        if ($claim->rowCount() !== 1) continue; // lost the race — try next campaign

        db()->prepare('UPDATE broadcast_campaigns SET last_claim_at=NOW() WHERE id=?')->execute([$camp['id']]);

        $n = db()->prepare('SELECT * FROM broadcast_numbers WHERE id=?');
        $n->execute([$row['id']]); $num = $n->fetch();

        // Open a CDR row for this attempt.
        $now = date('Y-m-d H:i:s');
        db()->prepare('INSERT INTO broadcast_calls (number_id,campaign_id,number,state,created_at,updated_at)
                       VALUES (?,?,?,?,?,?)')
            ->execute([$num['id'], $camp['id'], $num['number'], 'dialing', $now, $now]);

        $exts = array_map(function ($a) { return $a['ext']; }, bcast_active_agents());
        return [
            'id'          => (int)$num['id'],
            'campaign_id' => (int)$camp['id'],
            'number'      => $num['number'],
            'caller_id'   => $camp['caller_id'],
            'audio_ver'   => (string)$camp['audio_ver'],
            'agent_exts'  => array_values($exts),
        ];
    }
    return null;
}

// Record a system outcome from the switch for a number's latest call.
function bcast_record_result($numberId, $result, $duration, $answered, $agentId) {
    bcast_ensure();
    $numberId = (int)$numberId;
    $n = db()->prepare('SELECT * FROM broadcast_numbers WHERE id=?');
    $n->execute([$numberId]); $num = $n->fetch();
    if (!$num) return false;
    $camp = db()->prepare('SELECT * FROM broadcast_campaigns WHERE id=?');
    $camp->execute([$num['campaign_id']]); $camp = $camp->fetch();

    // Classify the outcome. Only GENUINELY TRANSIENT failures are retried:
    //   • no_answer / busy — they might pick up next time
    //   • no_agent         — no agent was free; worth trying again later
    // A carrier REJECTION — 603 Decline, 404 Not Found, invalid/blocked number — comes
    // back as 'failed' and will NEVER succeed on retry; retrying it just hammers the
    // number every few seconds (6×+ in the logs) and burns caller-ID reputation, so it
    // is TERMINAL. 'no_input' (they answered, heard the message, didn't press 1) is
    // terminal too — re-calling an uninterested person is spam.
    $transient = in_array($result, ['no_answer', 'busy', 'no_agent'], true);
    $maxAtt = $camp ? max(1, (int)$camp['max_attempts']) : 2;
    $newStatus = ($result === 'failed') ? 'failed' : 'done'; // keep a distinct terminal state for the UI
    $retryAt = null;
    if ($transient && (int)$num['attempts'] < $maxAtt) {
        $newStatus = 'retry';
        // Floor the backoff so a mis-set retry_minutes (0) can't cause rapid re-dialing.
        // Even transient failures wait at least a few minutes before another attempt.
        $mins = $camp ? (int)$camp['retry_minutes'] : 120;
        if ($mins < 3) $mins = 3;
        $retryAt = date('Y-m-d H:i:s', time() + $mins * 60);
    }
    db()->prepare('UPDATE broadcast_numbers SET status=?, result=?, locked_at=NULL, retry_at=? WHERE id=?')
        ->execute([$newStatus, $result, $retryAt, $numberId]);

    // Update the most recent CDR row for this number.
    db()->prepare('UPDATE broadcast_calls SET state="ended", result=?, answered=?, duration_sec=?, agent_id=?, updated_at=NOW()
                   WHERE number_id=? ORDER BY id DESC LIMIT 1')
        ->execute([$result, (int)$answered, (int)$duration, $agentId ?: null, $numberId]);
    return true;
}

function bcast_update_state($numberId, $state, $agentId = null) {
    bcast_ensure();
    db()->prepare('UPDATE broadcast_calls SET state=?, agent_id=COALESCE(?, agent_id), updated_at=NOW()
                   WHERE number_id=? ORDER BY id DESC LIMIT 1')
        ->execute([$state, $agentId ?: null, (int)$numberId]);
}
