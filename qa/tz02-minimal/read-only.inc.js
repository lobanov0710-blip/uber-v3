// TZ-02: isolated read-only addition from reviewed PR48; original runtime stays intact.
var tz02ReadOnly = (() => {
// Fixed server-owned SQL only. A legacy class/status or an old candidate is not
// evidence. The bound server time can tighten, never extend, document validity.
function trustedVehicleGuard(vehicle, now, matchClass = true) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(vehicle) || !/^\?[1-9][0-9]*$/.test(now) || typeof matchClass !== 'boolean') {
    throw new Error('Invalid vehicle admission SQL parameters');
  }
  return `EXISTS(SELECT 1 FROM vehicle_current_trusted_assessments tva
    WHERE tva.vehicle_id=${vehicle}.id AND tva.outcome='candidate' AND tva.class IS NOT NULL
      ${matchClass ? `AND tva.class=${vehicle}.class` : ''}
      AND typeof(${vehicle}.color)='text' AND length(${vehicle}.color)<=80
      AND length(trim(${vehicle}.color,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))>0
      AND instr(${vehicle}.color,char(0))=0 AND ${vehicle}.color NOT GLOB ('*['||char(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,127)||']*')
      AND NOT EXISTS(SELECT 1 FROM json_each(tva.evidence_json) e JOIN document_resources td ON td.id=json_extract(e.value,'$.documentId')
        WHERE td.expires_at IS NOT NULL AND td.expires_at<=MAX(${now},CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))))`;
}

// The order remains visible if the assignment cannot be shown. All checks
// and passenger fields come from one read, with no internal IDs selected.
const PASSENGER_ORDER_SQL = `
  SELECT o.id, o.status, o.route, o.from_place, o.to_place, o.trip_date,
    o.tariff, o.distance_km, o.duration_minutes, o.price_rub,
    o.created_at, o.updated_at, o.revision,
    v.id IS NOT NULL AS visible_assignment,
    v.make, v.model, v.color, v.plate
  FROM orders o
  LEFT JOIN order_assignments a ON a.order_id = o.id
    AND a.driver_id = o.driver_id
    AND a.state = 'active' AND a.revoked_at IS NULL
    AND o.status IN ('taken', 'in_progress')
  LEFT JOIN vehicles v ON v.id = a.vehicle_id AND v.driver_id = a.driver_id
    AND v.status IN ('approved', 'photo_check_required')
    AND ${trustedVehicleGuard('v', '?2')}
    AND EXISTS (
      SELECT 1 FROM staff_accounts s
      JOIN driver_profiles p ON p.staff_account_id = s.id
      WHERE s.id = a.driver_id AND s.role = 'driver' AND s.status = 'active'
        AND p.registration_status = 'approved' AND p.identity_status = 'verified'
    )
    AND NOT EXISTS (
      SELECT 1 FROM vehicle_reverification_assignment_holds h
      WHERE h.assignment_id = a.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM vehicle_photo_checks pc
      WHERE pc.vehicle_id = v.id AND pc.restriction_mode = 'immediate'
        AND pc.result <> 'passed'
    )
  WHERE o.id = ?1
`;

const fail = (error, status, headers) => json({ ok: false, error }, status, headers);

function passengerOrder(row) {
  return {
    id: row.id,
    status: row.status,
    route: row.route,
    from: row.from_place ?? '',
    to: row.to_place ?? '',
    date: row.trip_date,
    tariff: row.tariff,
    distance: row.distance_km,
    duration: row.duration_minutes,
    price: row.price_rub,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
    assignment: row.visible_assignment === 1 ? {
      // The administrative full_name is not an approved passenger display name.
      driverDisplayName: null,
      vehicle: { make: row.make, model: row.model, color: row.color, plate: row.plate }
    } : null
  };
}

async function passengerOrderStatusV2(req, env, allowedOrderId = null) {
  if (env?.PASSENGER_ASSIGNMENT_V2_ENABLED !== 'true') {
    return fail('not found', 404);
  }
  if (req.method !== 'POST') {
    return fail('method not allowed', 405, { Allow: 'POST' });
  }
  const proxy = await verifyProxyRequest(req, env, '/v2/order-status');
  if (!proxy.ok) return fail(proxy.error, proxy.status);

  const body = await safeJson(req);
  if (new URL(req.url).search || !body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || typeof body.accessToken !== 'string'
      || !body.accessToken.trim()) {
    return fail('invalid request', 400);
  }
  try {
    const access = await verifyPassengerOrderAccess(env, body.accessToken.trim());
    if (!access.ok || (allowedOrderId !== null && access.orderId !== allowedOrderId)) {
      return fail('forbidden', 403);
    }

    const row = await env.DB.prepare(PASSENGER_ORDER_SQL).bind(access.orderId, Date.now()).first();
    if (!row) return fail('order not found', 404);
    return json({ ok: true, order: passengerOrder(row) });
  } catch {
    console.error('PASSENGER ORDER STATUS V2 UNAVAILABLE');
    return fail('order read unavailable', 500);
  }
}

const TZ02_ORDER_ID = 'tz02_qa_synthetic_order';
const HOUR = 60 * 60 * 1000;
const secretPattern = /^[a-f0-9]{64}$/;

function ownerPhoneTz02Status(req, env, now = Date.now()) {
  if (env.APP_ENV !== 'staging' || env.ADMIN_PHONE_TEST_ONLY !== 'true'
      || req.method !== 'POST' || req.url !== `https://${ADMIN_PHONE_HOST}/v2/order-status`) {
    return null;
  }

  const until = env.TZ02_QA_UNTIL;
  const expires = typeof until === 'string' && /^\d{13}$/.test(until) ? Number(until) : 0;
  const hmac = env.TZ02_QA_HMAC;
  const passenger = env.TZ02_QA_PASSENGER;
  if (expires <= now || expires - now > 24 * HOUR
      || typeof hmac !== 'string' || !secretPattern.test(hmac)
      || typeof passenger !== 'string' || !secretPattern.test(passenger)
      || hmac === passenger
      || [env.PROXY_HMAC_SECRET, env.PASSENGER_ORDER_SECRET, env.JWT_SECRET, env.ADMIN_MFA_ENCRYPTION_KEY]
        .some(secret => secret === hmac || secret === passenger)) {
    return null;
  }

  return passengerOrderStatusV2(req, {
    DB: env.DB,
    PASSENGER_ASSIGNMENT_V2_ENABLED: 'true',
    PROXY_HMAC_SECRET: hmac,
    PASSENGER_ORDER_SECRET: passenger
  }, TZ02_ORDER_ID);
}
  return ownerPhoneTz02Status;
})();
