// Classes, class registrations, appointments, guest orders and the admin agenda.
// This file is loaded by server.js (it must sit next to server.js, not inside public).

module.exports = function (app, db, h) {
  const requireAdmin = h.requireAdmin;
  const AppError = h.AppError;

  // ---------- settings (change them here) ----------
  const SEATS = 10;                    // students in each batch
  const ZUHA_PHONE = '076 939 9741';
  const MONTHS_AHEAD = 6;              // how far ahead customers can book appointments
  const MAX_ACTIVE_PER_PHONE = 3;      // upcoming appointment requests allowed for one phone number
  const DELIVERY_FEE = 500;            // Rs. Keep this the same as DELIVERY_FEE in server.js

  // class times (a class lasts 2 hours)
  const TIMES = {
    morning: { label: 'Morning 9:30 am', start: 9 * 60 + 30,  end: 11 * 60 + 30 },
    night:   { label: 'Night 9:30 pm',   start: 21 * 60 + 30, end: 23 * 60 + 30 }
  };
  // the two henna appointment slots of every day
  const SLOTS = [
    { id: 1, label: 'Slot 1', time: '9:00 am to 12:00 noon', start: 9 * 60,  end: 12 * 60 },
    { id: 2, label: 'Slot 2', time: '2:00 pm to 5:00 pm',    start: 14 * 60, end: 17 * 60 }
  ];
  const DISTRICTS = ['Ampara', 'Anuradhapura', 'Badulla', 'Batticaloa', 'Colombo', 'Galle', 'Gampaha', 'Hambantota',
    'Jaffna', 'Kalutara', 'Kandy', 'Kegalle', 'Kilinochchi', 'Kurunegala', 'Mannar', 'Matale', 'Matara',
    'Monaragala', 'Mullaitivu', 'Nuwara Eliya', 'Polonnaruwa', 'Puttalam', 'Ratnapura', 'Trincomalee', 'Vavuniya'];
  const MARITAL = ['Single', 'Married', 'Other'];

  // ---------- small helpers ----------
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseYmd(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return (d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3]) ? d : null;
  }
  function today() { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); }
  function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function addMonths(d, n) {
    const x = new Date(d.getFullYear(), d.getMonth() + n, 1);
    const last = new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate();
    x.setDate(Math.min(d.getDate(), last));
    return x;
  }
  function cleanPhone(p) {
    const s = String(p || '').replace(/[\s-]/g, '');
    return /^\+?\d{9,12}$/.test(s) ? s : null;
  }
  function overlaps(a, b) { return a.start < b.end && b.start < a.end; }
  function fmtMin(m) {
    const h24 = Math.floor(m / 60), mm = m % 60;
    return (h24 % 12 === 0 ? 12 : h24 % 12) + ':' + pad(mm) + ' ' + (h24 < 12 ? 'am' : 'pm');
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function receiptNo(id) { return 'R-' + String(id).padStart(6, '0'); }

  // a simple limit so nobody can flood the forms: 'limit' tries per hour for each device
  const hits = {};
  function tooMany(bucket, ip, limit) {
    const k = bucket + '|' + ip;
    const now = Date.now();
    hits[k] = (hits[k] || []).filter(function (t) { return now - t < 3600000; });
    if (hits[k].length >= limit) return true;
    hits[k].push(now);
    return false;
  }

  // ---------- batches ----------
  function mapBatch(r) {
    const start = parseYmd(r.start_date);
    return {
      id: r.id, course_id: r.course_id, course_name: r.course_name, slug: r.slug, mode: r.mode, months: r.months,
      start_date: r.start_date,
      end_date: ymd(addDays(addMonths(start, r.months), -1)),
      time_slot: r.time_slot, time_label: TIMES[r.time_slot].label,
      days: String(r.days).split(',').filter(Boolean).map(Number),
      seats: r.seats, taken: Number(r.taken), paid: Number(r.paid)
    };
  }

  async function loadBatches(where, params) {
    const [rows] = await db.query(
      "SELECT b.id, b.course_id, DATE_FORMAT(b.start_date, '%Y-%m-%d') AS start_date, b.time_slot, b.days, b.seats, " +
      "c.name AS course_name, c.slug, c.months, c.mode, " +
      "(SELECT COUNT(*) FROM class_students s WHERE s.batch_id = b.id) AS taken, " +
      "(SELECT COUNT(*) FROM class_students s WHERE s.batch_id = b.id AND s.status = 'paid') AS paid " +
      "FROM class_batches b JOIN courses c ON c.id = b.course_id " + (where || '') +
      " ORDER BY b.start_date ASC, b.time_slot ASC, b.id ASC", params || []
    );
    return rows.map(mapBatch);
  }

  function batchState(b) {
    const t = ymd(today());
    if (b.end_date < t) return 'finished';
    if (b.start_date <= t) return 'running';
    return 'upcoming';
  }

  // does this batch hold a class on this date? (the start date always counts)
  function runsOn(b, d) {
    const k = ymd(d);
    if (k === b.start_date) return true;
    return k >= b.start_date && k <= b.end_date && b.days.indexOf(d.getDay()) !== -1;
  }

  // ====================================================================
  //  CLASSES (students register as guests, no login)
  // ====================================================================
  app.get('/api/classes', async (req, res) => {
    try {
      const [courses] = await db.query('SELECT id, slug, name, mode, months, monthly_fee, admission_fee FROM courses ORDER BY sort_order, id');
      const batches = await loadBatches('WHERE b.start_date >= ?', [ymd(today())]);   // only batches that have not started
      res.json({
        zuha_phone: ZUHA_PHONE, seats: SEATS,
        courses: courses.map(function (c) {
          return {
            id: c.id, slug: c.slug, name: c.name, mode: c.mode, months: c.months,
            monthly_fee: Number(c.monthly_fee), admission_fee: Number(c.admission_fee),
            batches: batches.filter(function (b) { return b.course_id === c.id; }).map(function (b) {
              return {
                id: b.id, start_date: b.start_date, end_date: b.end_date, time_slot: b.time_slot, time_label: b.time_label,
                days: b.days, seats: b.seats, taken: b.taken, left: Math.max(b.seats - b.taken, 0)
              };
            })
          };
        })
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ courses: [] });
    }
  });

  function cleanStudent(b) {
    const f = {
      full_name: String(b.full_name || '').trim(),
      address: String(b.address || '').trim(),
      city: String(b.city || '').trim(),
      district: String(b.district || ''),
      contact_no: cleanPhone(b.contact_no),
      age: Number(b.age),
      education: String(b.education || '').trim(),
      school: String(b.school || '').trim(),
      occupation: String(b.occupation || '').trim(),
      dob: parseYmd(b.date_of_birth),
      marital_status: String(b.marital_status || ''),
      whatsapp_no: cleanPhone(b.whatsapp_no),
      guardian_no: cleanPhone(b.guardian_no),
      requests: String(b.requests || '').trim()
    };
    let error = null;
    if (f.full_name.length < 2 || f.full_name.length > 100) error = 'Please enter your full name.';
    else if (f.address.length < 5 || f.address.length > 300) error = 'Please enter your address.';
    else if (f.city.length < 2 || f.city.length > 60) error = 'Please enter your city.';
    else if (DISTRICTS.indexOf(f.district) === -1) error = 'Please choose your district.';
    else if (!f.contact_no) error = 'Enter a valid contact number.';
    else if (!Number.isInteger(f.age) || f.age < 8 || f.age > 90) error = 'Enter your age.';
    else if (f.education.length < 2 || f.education.length > 150) error = 'Enter your education qualifications or education status.';
    else if (f.school.length > 150) error = 'School or college name is too long.';
    else if (f.occupation.length > 100) error = 'Occupation is too long.';
    else if (!f.dob || f.dob.getFullYear() < 1930 || f.dob > addDays(today(), -365 * 8)) error = 'Enter your date of birth.';
    else if (MARITAL.indexOf(f.marital_status) === -1) error = 'Please choose your marital status.';
    else if (!f.whatsapp_no) error = 'Enter a valid WhatsApp number.';
    else if (!f.guardian_no) error = 'Enter a valid guardian number.';
    else if (f.requests.length > 500) error = 'Your request is too long (max 500 characters).';
    return { error: error, f: f };
  }

  app.post('/api/classes/register', async (req, res) => {
    const body = req.body || {};
    const batchId = parseInt(body.batch_id, 10);
    const c = cleanStudent(body);
    if (c.error) return res.json({ ok: false, message: c.error });
    if (!(batchId > 0)) return res.json({ ok: false, message: 'Please choose a batch.' });
    if (tooMany('class', req.ip, 6)) {
      return res.status(429).json({ ok: false, message: 'Too many registrations from this device. Please try again later or call Zuha on ' + ZUHA_PHONE + '.' });
    }
    const f = c.f;

    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();

      const [bt] = await conn.query(
        "SELECT b.id, b.course_id, DATE_FORMAT(b.start_date, '%Y-%m-%d') AS start_date, b.time_slot, b.seats, c.name, c.admission_fee " +
        "FROM class_batches b JOIN courses c ON c.id = b.course_id WHERE b.id = ? FOR UPDATE OF b", [batchId]
      );
      if (bt.length === 0) throw new AppError('This batch is no longer available. Please refresh the page.');
      const batch = bt[0];
      if (batch.start_date < ymd(today())) throw new AppError('This batch has already started. Please choose another batch.');

      // the same phone number can register only once for a course
      const [dup] = await conn.query(
        'SELECT s.id FROM class_students s JOIN class_batches b2 ON b2.id = s.batch_id ' +
        'WHERE b2.course_id = ? AND (s.contact_no IN (?, ?) OR s.whatsapp_no IN (?, ?))',
        [batch.course_id, f.contact_no, f.whatsapp_no, f.contact_no, f.whatsapp_no]
      );
      if (dup.length > 0) throw new AppError('This phone number is already registered for this course. Please call Zuha on ' + ZUHA_PHONE + ' if you need help.');

      const [cnt] = await conn.query('SELECT COUNT(*) AS n FROM class_students WHERE batch_id = ?', [batchId]);
      if (Number(cnt[0].n) >= batch.seats) throw new AppError('Sorry, this batch is full. Please choose another batch.');

      await conn.query(
        'INSERT INTO class_students (batch_id, full_name, address, city, district, contact_no, age, education, school, ' +
        'occupation, date_of_birth, marital_status, whatsapp_no, guardian_no, requests) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [batchId, f.full_name, f.address, f.city, f.district, f.contact_no, f.age, f.education,
         f.school || null, f.occupation || null, ymd(f.dob), f.marital_status, f.whatsapp_no, f.guardian_no, f.requests || null]
      );
      await conn.commit();
      res.json({
        ok: true, course: batch.name, start_date: batch.start_date, time_label: TIMES[batch.time_slot].label,
        admission_fee: Number(batch.admission_fee), zuha_phone: ZUHA_PHONE
      });
    } catch (err) {
      try { if (conn) await conn.rollback(); } catch (e) {}
      if (err instanceof AppError) return res.json({ ok: false, message: err.message });
      console.error(err);
      res.json({ ok: false, message: 'Could not save your registration. Please try again.' });
    } finally {
      if (conn) conn.release();
    }
  });

  // ====================================================================
  //  PRODUCT ORDERS FROM GUESTS (no login: only postage details are saved)
  // ====================================================================
  app.post('/api/orders/guest', async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const address = String(b.address || '').trim();
    const city = String(b.city || '').trim();
    const district = String(b.district || '');
    const phone1 = cleanPhone(b.phone1);
    const phone2 = cleanPhone(b.phone2);

    let error = null;
    if (name.length < 2 || name.length > 100) error = 'Please enter your full name.';
    else if (address.length < 5 || address.length > 300) error = 'Please enter your full delivery address.';
    else if (!phone1) error = 'Enter a valid first telephone number.';
    else if (!phone2) error = 'Enter a valid second telephone number.';
    else if (DISTRICTS.indexOf(district) === -1) error = 'Please choose your district.';
    else if (city.length < 2 || city.length > 60) error = 'Please enter your city.';
    else if (!Array.isArray(b.items) || b.items.length === 0) error = 'Your cart is empty.';
    if (error) return res.json({ ok: false, message: error });
    if (tooMany('order', req.ip, 6)) {
      return res.status(429).json({ ok: false, message: 'Too many orders from this device. Please try again later or call Zuha on ' + ZUHA_PHONE + '.' });
    }

    // merge repeated items and check the numbers
    const wanted = {};
    for (const it of b.items.slice(0, 40)) {
      const vid = parseInt(it.vid, 10);
      const qty = parseInt(it.qty, 10);
      if (!(vid > 0) || !(qty >= 1) || qty > 100) {
        return res.json({ ok: false, message: 'Something is wrong with your cart. Please refresh the page.' });
      }
      wanted[vid] = (wanted[vid] || 0) + qty;
    }

    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();

      const lines = [];
      let subtotal = 0;
      const ids = Object.keys(wanted).map(Number).sort(function (a, c) { return a - c; });
      for (const vid of ids) {
        const qty = wanted[vid];
        // prices always come from the database, never from the browser
        const [rows] = await conn.query(
          'SELECT v.id, v.pack_size, v.price, v.stock, p.name FROM product_variants v ' +
          'JOIN products p ON p.id = v.product_id WHERE v.id = ? FOR UPDATE', [vid]
        );
        if (rows.length === 0) throw new AppError('An item in your cart is no longer available. Please refresh the page.');
        const r = rows[0];
        if (r.stock < qty) {
          throw new AppError(r.stock <= 0
            ? r.name + ' (' + r.pack_size + ') is out of stock now.'
            : r.name + ' (' + r.pack_size + ') has only ' + r.stock + ' left.');
        }
        const price = Number(r.price);
        subtotal += price * qty;
        lines.push({ id: r.id, name: r.name, pack_size: r.pack_size, price: price, qty: qty });
      }

      const total = subtotal + DELIVERY_FEE;
      const [ins] = await conn.query(
        'INSERT INTO orders (customer_name, address, phone1, phone2, district, city, subtotal, delivery_fee, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [name, address, phone1, phone2, district, city, subtotal, DELIVERY_FEE, total]
      );
      for (const l of lines) {
        await conn.query(
          'INSERT INTO order_items (order_id, variant_id, product_name, pack_size, unit_price, qty) VALUES (?, ?, ?, ?, ?, ?)',
          [ins.insertId, l.id, l.name, l.pack_size, l.price, l.qty]
        );
        await conn.query('UPDATE product_variants SET stock = stock - ? WHERE id = ?', [l.qty, l.id]);
      }
      await conn.commit();
      res.json({ ok: true, orderId: ins.insertId, receipt_no: receiptNo(ins.insertId), subtotal: subtotal, delivery_fee: DELIVERY_FEE, total: total });
    } catch (err) {
      try { if (conn) await conn.rollback(); } catch (e) {}
      if (err instanceof AppError) return res.json({ ok: false, message: err.message });
      console.error(err);
      res.json({ ok: false, message: 'Could not place your order. Please try again.' });
    } finally {
      if (conn) conn.release();
    }
  });

  // ====================================================================
  //  CLASSES (admin)
  // ====================================================================
  app.get('/api/admin/classes', requireAdmin, async (req, res) => {
    try {
      const [courses] = await db.query('SELECT id, slug, name, mode, months, monthly_fee, admission_fee FROM courses ORDER BY sort_order, id');
      const batches = await loadBatches('', []);
      res.json({
        seats: SEATS,
        courses: courses.map(function (c) {
          return { id: c.id, slug: c.slug, name: c.name, mode: c.mode, months: c.months, monthly_fee: Number(c.monthly_fee), admission_fee: Number(c.admission_fee) };
        }),
        batches: batches.map(function (b) { return Object.assign({}, b, { state: batchState(b) }); })
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ courses: [], batches: [] });
    }
  });

  app.put('/api/admin/courses/:id', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const monthly = Number((req.body || {}).monthly_fee);
    const admission = Number((req.body || {}).admission_fee);
    if (!(monthly > 0) || monthly > 10000000) return res.json({ ok: false, message: 'Enter the monthly fee.' });
    if (!(admission >= 0) || admission > 10000000) return res.json({ ok: false, message: 'Enter the admission fee (0 or more).' });
    try {
      const [r] = await db.query('UPDATE courses SET monthly_fee = ?, admission_fee = ? WHERE id = ?', [monthly, admission, id]);
      res.json(r.affectedRows ? { ok: true, message: 'Fees saved.' } : { ok: false, message: 'Course not found.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not save the fees.' });
    }
  });

  app.post('/api/admin/batches', requireAdmin, async (req, res) => {
    const b = req.body || {};
    const courseId = parseInt(b.course_id, 10);
    const start = parseYmd(b.start_date);
    const slot = String(b.time_slot || '');
    let days = Array.isArray(b.days) ? b.days.map(Number) : [];
    days = days.filter(function (d, i) { return Number.isInteger(d) && d >= 0 && d <= 6 && days.indexOf(d) === i; }).sort();

    if (!start) return res.json({ ok: false, message: 'Choose the start date.' });
    if (start < today()) return res.json({ ok: false, message: 'The start date cannot be in the past.' });
    if (!TIMES[slot]) return res.json({ ok: false, message: 'Choose the class time.' });
    if (days.length === 0) return res.json({ ok: false, message: 'Tick at least one class day.' });
    try {
      const [c] = await db.query('SELECT id FROM courses WHERE id = ?', [courseId]);
      if (c.length === 0) return res.json({ ok: false, message: 'Choose a course.' });
      const [dup] = await db.query('SELECT id FROM class_batches WHERE course_id = ? AND start_date = ? AND time_slot = ?', [courseId, ymd(start), slot]);
      if (dup.length > 0) return res.json({ ok: false, message: 'That batch already exists.' });
      await db.query('INSERT INTO class_batches (course_id, start_date, time_slot, days, seats) VALUES (?, ?, ?, ?, ?)',
        [courseId, ymd(start), slot, days.join(','), SEATS]);
      res.json({ ok: true, message: 'Batch added. Students can now pick it on the Classes page.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not add the batch.' });
    }
  });

  app.delete('/api/admin/batches/:id', requireAdmin, async (req, res) => {
    try {
      const [r] = await db.query('DELETE FROM class_batches WHERE id = ?', [parseInt(req.params.id, 10)]);   // its students are removed too
      res.json(r.affectedRows ? { ok: true, message: 'Batch removed.' } : { ok: false, message: 'Batch not found.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not remove the batch.' });
    }
  });

  app.get('/api/admin/batches/:id/students', requireAdmin, async (req, res) => {
    try {
      const [rows] = await db.query(
        "SELECT id, full_name, address, city, district, contact_no, age, education, school, occupation, " +
        "DATE_FORMAT(date_of_birth, '%Y-%m-%d') AS date_of_birth, marital_status, whatsapp_no, guardian_no, requests, status, created_at, paid_at " +
        "FROM class_students WHERE batch_id = ? ORDER BY created_at ASC, id ASC", [parseInt(req.params.id, 10)]
      );
      res.json(rows);
    } catch (err) {
      console.error(err);
      res.status(500).json([]);
    }
  });

  app.post('/api/admin/students/:id/status', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const action = String((req.body || {}).action || '');
    try {
      let r;
      if (action === 'paid') r = await db.query("UPDATE class_students SET status = 'paid', paid_at = NOW() WHERE id = ?", [id]);
      else if (action === 'pending') r = await db.query("UPDATE class_students SET status = 'pending', paid_at = NULL WHERE id = ?", [id]);
      else return res.json({ ok: false, message: 'Unknown action.' });
      res.json(r[0].affectedRows ? { ok: true, message: action === 'paid' ? 'Marked as paid.' : 'Marked as pending.' } : { ok: false, message: 'Student not found.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Something went wrong.' });
    }
  });

  app.delete('/api/admin/students/:id', requireAdmin, async (req, res) => {
    try {
      const [r] = await db.query('DELETE FROM class_students WHERE id = ?', [parseInt(req.params.id, 10)]);
      res.json(r.affectedRows ? { ok: true, message: 'Student removed. The seat is free again on the Classes page.' } : { ok: false, message: 'Student not found.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not remove the student.' });
    }
  });

  // ====================================================================
  //  APPOINTMENTS (customers)
  // ====================================================================
  // what is free, booked or busy on every bookable day (from tomorrow, 6 months ahead)
  async function buildCalendar() {
    const t = today();
    const first = addDays(t, 1);
    const last = addMonths(t, MONTHS_AHEAD);
    const firstStr = ymd(first), lastStr = ymd(last);

    const [rules] = await db.query(
      "SELECT kind, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, label " +
      "FROM calendar_rules WHERE end_date >= ? AND start_date <= ?", [firstStr, lastStr]
    );
    const batches = await loadBatches('', []);
    const [appts] = await db.query(
      "SELECT DATE_FORMAT(appt_date, '%Y-%m-%d') AS d, slot, COUNT(*) AS n FROM appointments " +
      "WHERE status IN ('pending','confirmed') AND appt_date BETWEEN ? AND ? GROUP BY appt_date, slot", [firstStr, lastStr]
    );
    const taken = {};
    appts.forEach(function (a) { taken[a.d + '#' + a.slot] = Number(a.n); });

    const days = {};
    for (let d = new Date(first); d <= last; d = addDays(d, 1)) {
      const key = ymd(d);
      const blocked = rules.some(function (r) { return r.kind === 'blocked' && r.start_date <= key && key <= r.end_date; });
      const fest = rules.filter(function (r) { return r.kind === 'festival' && r.start_date <= key && key <= r.end_date; })[0];
      const classes = batches.filter(function (b) { return runsOn(b, d); });
      const info = { festival: fest ? fest.label : null, slots: {} };
      SLOTS.forEach(function (s) {
        let state = 'free';
        if (blocked) state = 'busy';
        else if (classes.some(function (b) { return overlaps(s, TIMES[b.time_slot]); })) state = 'busy';
        else if (!fest && (taken[key + '#' + s.id] || 0) >= 1) state = 'booked';   // Eid weeks: no limit
        info.slots[s.id] = state;
      });
      days[key] = info;
    }
    return {
      first: firstStr, last: lastStr, zuha_phone: ZUHA_PHONE,
      slots: SLOTS.map(function (s) { return { id: s.id, label: s.label, time: s.time }; }),
      days: days
    };
  }

  app.get('/api/calendar', async (req, res) => {
    try {
      res.json(await buildCalendar());
    } catch (err) {
      console.error(err);
      res.status(500).json({ days: {} });
    }
  });

  // one booking at a time, so two customers cannot take the same slot
  let queue = Promise.resolve();
  function inQueue(fn) {
    const run = queue.then(fn);
    queue = run.catch(function () {});
    return run;
  }

  app.post('/api/appointments', async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const phone = cleanPhone(b.phone);
    const slot = parseInt(b.slot, 10);
    const date = parseYmd(b.date);
    if (name.length < 2 || name.length > 100) return res.json({ ok: false, message: 'Please enter your name.' });
    if (!phone) return res.json({ ok: false, message: 'Enter a valid phone number.' });
    if (!date || !SLOTS.some(function (s) { return s.id === slot; })) return res.json({ ok: false, message: 'Please choose a date and a slot.' });
    if (tooMany('appt', req.ip, 8)) return res.status(429).json({ ok: false, message: 'Too many requests. Please try again later or call Zuha on ' + ZUHA_PHONE + '.' });

    try {
      await inQueue(async function () {
        const cal = await buildCalendar();
        const day = cal.days[ymd(date)];
        if (!day) throw new AppError('That date is not open for booking. Please choose another day.');
        const state = day.slots[slot];
        if (state === 'busy') throw new AppError('Sorry, Zuha is not available at that time. Please choose another slot.');
        if (state === 'booked') throw new AppError('Sorry, that slot was just booked. Please choose another slot.');

        const [active] = await db.query(
          "SELECT COUNT(*) AS n FROM appointments WHERE phone = ? AND status IN ('pending','confirmed') AND appt_date >= ?", [phone, ymd(today())]
        );
        if (Number(active[0].n) >= MAX_ACTIVE_PER_PHONE) {
          throw new AppError('This phone number already has ' + MAX_ACTIVE_PER_PHONE + ' upcoming bookings. Please call Zuha on ' + ZUHA_PHONE + ' to book more.');
        }
        await db.query('INSERT INTO appointments (appt_date, slot, customer_name, phone) VALUES (?, ?, ?, ?)', [ymd(date), slot, name, phone]);
      });
      res.json({ ok: true, message: 'Thank you, ' + name + '! Your request has been received. Zuha will contact you ASAP for further details.', zuha_phone: ZUHA_PHONE });
    } catch (err) {
      if (err instanceof AppError) return res.json({ ok: false, message: err.message });
      console.error(err);
      res.json({ ok: false, message: 'Could not save your request. Please try again.' });
    }
  });

  // ====================================================================
  //  APPOINTMENTS (admin)
  // ====================================================================
  app.get('/api/admin/appointments', requireAdmin, async (req, res) => {
    try {
      const [rows] = await db.query(
        "SELECT id, DATE_FORMAT(appt_date, '%Y-%m-%d') AS appt_date, slot, customer_name, phone, status, created_at " +
        "FROM appointments ORDER BY appt_date DESC, slot ASC, id DESC LIMIT 600"
      );
      res.json(rows.map(function (r) {
        const s = SLOTS.filter(function (x) { return x.id === r.slot; })[0];
        return Object.assign({}, r, { slot_label: s ? s.label : 'Slot ' + r.slot, slot_time: s ? s.time : '' });
      }));
    } catch (err) {
      console.error(err);
      res.status(500).json([]);
    }
  });

  app.post('/api/admin/appointments/:id/status', requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const action = String((req.body || {}).action || '');
    try {
      let r;
      if (action === 'confirm') {
        r = await db.query("UPDATE appointments SET status = 'confirmed', decided_at = NOW() WHERE id = ? AND status = 'pending'", [id]);
        return res.json(r[0].affectedRows ? { ok: true, message: 'Appointment confirmed. It is now in your confirmed schedule.' } : { ok: false, message: 'Only a pending request can be confirmed.' });
      }
      if (action === 'decline') {
        r = await db.query("UPDATE appointments SET status = 'declined', decided_at = NOW() WHERE id = ? AND status IN ('pending','confirmed')", [id]);
        return res.json(r[0].affectedRows ? { ok: true, message: 'Appointment declined. The slot is free again.' } : { ok: false, message: 'This appointment is already declined.' });
      }
      res.json({ ok: false, message: 'Unknown action.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Something went wrong.' });
    }
  });

  app.delete('/api/admin/appointments/:id', requireAdmin, async (req, res) => {
    try {
      const [r] = await db.query('DELETE FROM appointments WHERE id = ?', [parseInt(req.params.id, 10)]);
      res.json(r.affectedRows ? { ok: true, message: 'Appointment deleted.' } : { ok: false, message: 'Appointment not found.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not delete.' });
    }
  });

  // festival weeks (unlimited bookings) and blocked dates (Zuha is away)
  app.get('/api/admin/calendar-rules', requireAdmin, async (req, res) => {
    try {
      const [rows] = await db.query(
        "SELECT id, kind, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, label " +
        "FROM calendar_rules ORDER BY start_date ASC, id ASC"
      );
      res.json(rows);
    } catch (err) {
      console.error(err);
      res.status(500).json([]);
    }
  });

  app.post('/api/admin/calendar-rules', requireAdmin, async (req, res) => {
    const b = req.body || {};
    const kind = String(b.kind || '');
    const start = parseYmd(b.start_date);
    const end = parseYmd(b.end_date);
    const label = String(b.label || '').trim();
    if (kind !== 'festival' && kind !== 'blocked') return res.json({ ok: false, message: 'Unknown type.' });
    if (label.length < 2 || label.length > 80) return res.json({ ok: false, message: 'Enter a name, for example Eid ul Fitr week.' });
    if (!start || !end) return res.json({ ok: false, message: 'Choose the start and end dates.' });
    if (end < start) return res.json({ ok: false, message: 'The end date cannot be before the start date.' });
    if (end < today()) return res.json({ ok: false, message: 'These dates are already in the past.' });
    if ((end - start) / 86400000 > 60) return res.json({ ok: false, message: 'Please choose a period of 60 days or less.' });
    try {
      await db.query('INSERT INTO calendar_rules (kind, start_date, end_date, label) VALUES (?, ?, ?, ?)', [kind, ymd(start), ymd(end), label]);
      res.json({ ok: true, message: kind === 'festival' ? 'Festival week saved. Bookings are unlimited on these days.' : 'Dates blocked. Customers cannot book them.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not save.' });
    }
  });

  app.delete('/api/admin/calendar-rules/:id', requireAdmin, async (req, res) => {
    try {
      const [r] = await db.query('DELETE FROM calendar_rules WHERE id = ?', [parseInt(req.params.id, 10)]);
      res.json(r.affectedRows ? { ok: true, message: 'Removed.' } : { ok: false, message: 'Not found.' });
    } catch (err) {
      console.error(err);
      res.json({ ok: false, message: 'Could not remove.' });
    }
  });

  // ====================================================================
  //  DASHBOARD: what needs attention, and the next 7 days
  // ====================================================================
  app.get('/api/admin/agenda', requireAdmin, async (req, res) => {
    try {
      const t = today();
      const tStr = ymd(t);
      const tomorrowStr = ymd(addDays(t, 1));
      const lastDay = addDays(t, 6);
      const batches = (await loadBatches('', [])).filter(function (b) { return batchState(b) !== 'finished'; });
      const attention = [];

      const [ps] = await db.query("SELECT COUNT(*) AS n FROM class_students WHERE status = 'pending'");
      const [pa] = await db.query("SELECT COUNT(*) AS n FROM appointments WHERE status = 'pending' AND appt_date >= ?", [tStr]);
      const [ca] = await db.query("SELECT COUNT(*) AS n FROM appointments WHERE status = 'confirmed' AND appt_date >= ?", [tStr]);
      const pendingStudents = Number(ps[0].n), pendingAppts = Number(pa[0].n), confirmedAppts = Number(ca[0].n);

      if (pendingAppts) attention.push({ level: 'warn', icon: '📅', text: plural(pendingAppts, 'appointment request needs', 'appointment requests need') + ' your confirmation.', href: 'admin-appointments.html' });
      if (pendingStudents) attention.push({ level: 'warn', icon: '🎓', text: plural(pendingStudents, 'student has', 'students have') + ' not paid the admission fee yet.', href: 'admin-classes.html' });

      batches.forEach(function (b) {
        const daysToStart = Math.round((parseYmd(b.start_date) - t) / 86400000);
        if (batchState(b) !== 'upcoming' || daysToStart > 14) return;
        const when = daysToStart === 0 ? 'today' : daysToStart === 1 ? 'tomorrow' : 'in ' + daysToStart + ' days';
        if (b.taken === 0) {
          attention.push({ level: 'warn', icon: '📣', href: 'admin-classes.html', text: b.course_name + ' (' + b.time_label + ') starts ' + when + ' and has no students yet.' });
        } else if (daysToStart <= 7) {
          const unpaid = b.taken - b.paid;
          attention.push({
            level: unpaid > 0 ? 'warn' : 'go', icon: '🎓', href: 'admin-classes.html',
            text: b.course_name + ' (' + b.time_label + ') starts ' + when + ': ' + b.taken + ' of ' + b.seats + ' seats filled' + (unpaid > 0 ? ', ' + unpaid + ' not paid yet.' : '.')
          });
        }
      });

      // the next 7 days
      const [ap] = await db.query(
        "SELECT DATE_FORMAT(appt_date, '%Y-%m-%d') AS d, slot, customer_name, status FROM appointments " +
        "WHERE status IN ('pending','confirmed') AND appt_date BETWEEN ? AND ? ORDER BY appt_date, slot", [tStr, ymd(lastDay)]
      );
      const [rules] = await db.query(
        "SELECT kind, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, label " +
        "FROM calendar_rules WHERE end_date >= ? AND start_date <= ?", [tStr, ymd(lastDay)]
      );
      const week = [];
      for (let i = 0; i < 7; i++) {
        const d = addDays(t, i), key = ymd(d);
        const fest = rules.filter(function (r) { return r.kind === 'festival' && r.start_date <= key && key <= r.end_date; })[0];
        const blk = rules.filter(function (r) { return r.kind === 'blocked' && r.start_date <= key && key <= r.end_date; })[0];
        const appts = ap.filter(function (a) { return a.d === key; }).map(function (a) {
          const s = SLOTS.filter(function (x) { return x.id === a.slot; })[0];
          return { name: a.customer_name, time: s ? fmtMin(s.start) : '', status: a.status };
        });
        const classes = batches.filter(function (b) { return runsOn(b, d); }).map(function (b) {
          return { course: b.course_name, time: TIMES[b.time_slot].label, starts: b.start_date === key };
        });
        week.push({ date: key, classes: classes, appointments: appts, festival: fest ? fest.label : null, blocked: blk ? blk.label : null });

        if (key === tomorrowStr) {
          classes.forEach(function (c) {
            if (!c.starts) attention.push({ level: 'go', icon: '🔔', href: 'admin-classes.html', text: 'Reminder: ' + c.course + ' class tomorrow, ' + c.time + '.' });
          });
          const sure = appts.filter(function (a) { return a.status === 'confirmed'; }).length;
          if (sure) attention.push({ level: 'go', icon: '🔔', href: 'admin-appointments.html', text: 'Reminder: ' + plural(sure, 'confirmed appointment', 'confirmed appointments') + ' tomorrow.' });
        }
      }

      res.json({
        attention: attention.slice(0, 12),
        week: week,
        students_pending: pendingStudents,
        appointments: { pending: pendingAppts, confirmed_upcoming: confirmedAppts },
        batches: batches.map(function (b) {
          return {
            id: b.id, course: b.course_name, start_date: b.start_date, end_date: b.end_date, time: b.time_label,
            days: b.days, seats: b.seats, taken: b.taken, paid: b.paid, state: batchState(b)
          };
        })
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ ok: false, message: 'Could not load the agenda.' });
    }
  });
};