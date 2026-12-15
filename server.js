const express = require('express');
const session = require('express-session');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json());
app.use(session({
  secret: 'change-this-to-any-long-secret-words',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 8 }
}));
app.use(express.static('public'));

const db = mysql.createPool({
  host: 'localhost',
  user: 'root',
  password: 'Mehendi202610',
  database: 'zuhas_mehendi'
});

// ---------- settings ----------
const CATEGORIES = [
  { name: 'Henna Powder',   measure: 'solid'  },
  { name: 'Henna Paste',    measure: 'solid'  },
  { name: 'Oils',           measure: 'liquid' },
  { name: 'Henna Cones',    measure: 'size'   },
  { name: 'Nail Cones',     measure: 'size'   },
  { name: 'Practice Books', measure: 'single' },
  { name: 'Bowls & Cups',   measure: 'single' },
  { name: 'Accessories',    measure: 'single' }
];
const CATEGORY_NAMES = CATEGORIES.map(function (c) { return c.name; });

// what a size label may look like for each way of selling a product
const LABEL_RULES = {
  solid:  /^\d{1,4}(\.\d{1,2})?(g|kg)$/,
  liquid: /^\d{1,4}(\.\d{1,2})?(ml|l)$/,
  size:   /^(S|M|L)$/,
  single: /^Each$/
};

const FAST_LIMIT = 20;      // sold this many (all sizes) = Best Seller
const LOW_STOCK = 5;        // restock alert at or below this
const DELIVERY_FEE = 500;   // Rs
const DISTRICTS = ['Ampara', 'Anuradhapura', 'Badulla', 'Batticaloa', 'Colombo', 'Galle', 'Gampaha', 'Hambantota',
  'Jaffna', 'Kalutara', 'Kandy', 'Kegalle', 'Kilinochchi', 'Kurunegala', 'Mannar', 'Matale', 'Matara',
  'Monaragala', 'Mullaitivu', 'Nuwara Eliya', 'Polonnaruwa', 'Puttalam', 'Ratnapura', 'Trincomalee', 'Vavuniya'];

class AppError extends Error {}

function receiptNo(id) {
  return 'R-' + String(id).padStart(6, '0');
}

function sizeRank(label) {
  if (label === 'Each') return 0;
  if (label === 'S') return 1;
  if (label === 'M') return 2;
  if (label === 'L') return 3;
  const m = /^([\d.]+)(g|kg|ml|l)$/.exec(label);
  if (!m) return 1e12;
  const n = parseFloat(m[1]);
  return (m[2] === 'kg' || m[2] === 'l') ? n * 1000 : n;
}

// ---------- image uploads ----------
const uploadDir = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
const upload = multer({
  storage: multer.diskStorage({
    destination: function (req, file, cb) { cb(null, uploadDir); },
    filename: function (req, file, cb) {
      cb(null, Date.now() + '-' + Math.round(Math.random() * 1e6) + EXT[file.mimetype]);
    }
  }),
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    if (EXT[file.mimetype]) cb(null, true);
    else cb(new Error('Please choose a PNG, JPG or WEBP image.'));
  }
});

function uploadImage(req, res, next) {
  upload.single('image')(req, res, function (err) {
    if (err) {
      return res.json({
        ok: false,
        message: err.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 3 MB.' : err.message
      });
    }
    next();
  });
}
function removeUploaded(file) {
  if (file) fs.unlink(file.path, function () {});
}
function removeFile(imagePath) {
  if (!imagePath || imagePath.indexOf('/uploads/') !== 0) return;
  fs.unlink(path.join(__dirname, 'public', imagePath), function () {});
}

// ---------- who may do what ----------
function requireLogin(req, res, next) {
  if (req.session.user) return next();
  res.status(401).json({ ok: false, message: 'Please log in first.' });
}
function requireAdmin(req, res, next) {
  if (req.session.user && req.session.user.role === 'admin') return next();
  res.status(403).json({ ok: false, message: 'Admin only. Please log in as the admin.' });
}

// ---------- checking what the admin sends ----------
function cleanProduct(b) {
  const name = String(b.name || '').trim();
  const description = String(b.description || '').trim();
  const category = String(b.category || '');
  const measure = String(b.measure || '');
  let error = null;
  if (name.length < 2 || name.length > 100) error = 'Product name must be 2 to 100 characters.';
  else if (CATEGORY_NAMES.indexOf(category) === -1) error = 'Please choose a category.';
  else if (!LABEL_RULES[measure]) error = 'Please choose how this product is sold.';
  else if (description.length > 1000) error = 'Description is too long (max 1000 characters).';
  return { error: error, name: name, description: description, category: category, measure: measure };
}

function cleanVariants(raw, measure) {
  let list;
  try { list = JSON.parse(raw); } catch (e) { return { error: 'Sizes are missing.' }; }
  if (!Array.isArray(list) || list.length === 0) return { error: 'Tick at least one size.' };
  const seen = {};
  const out = [];
  for (const v of list) {
    const size = String(v.pack_size || '');
    const price = Number(v.price);
    const stockText = String(v.stock === undefined || v.stock === null ? '' : v.stock).trim();
    const stock = Number(stockText);
    if (!LABEL_RULES[measure].test(size)) return { error: 'Invalid size: ' + size };
    if ((measure === 'solid' || measure === 'liquid') && !(parseFloat(size) > 0)) return { error: 'Invalid size: ' + size };
    if (seen[size]) return { error: 'Each size can only be added once.' };
    if (!(price > 0) || price > 10000000) return { error: 'Enter a price above 0 for ' + size + '.' };
    if (stockText === '' || !Number.isInteger(stock) || stock < 0 || stock > 100000) {
      return { error: 'Stock for ' + size + ' must be a whole number (0 or more).' };
    }
    seen[size] = true;
    out.push({ pack_size: size, price: price, stock: stock });
  }
  return { variants: out };
}

function cleanPhone(p) {
  const s = String(p || '').replace(/[\s-]/g, '');
  return /^\+?\d{9,12}$/.test(s) ? s : null;
}

// ---------- SIGN UP ----------
app.post('/signup', async (req, res) => {
  const { username, password, email, phone } = req.body;
  if (!username || !email || !phone || !password || password.length !== 6) {
    return res.json({ ok: false, message: 'Fill everything. Password must be exactly 6 characters.' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    await db.query(
      'INSERT INTO users (username, password, email, phone) VALUES (?, ?, ?, ?)',
      [username, hash, email, phone]
    );
    res.json({ ok: true, message: 'Account created! You can log in now.' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.json({ ok: false, message: 'That username is taken.' });
    console.error(err);
    res.json({ ok: false, message: 'Something went wrong.' });
  }
});

// ---------- LOGIN ----------
app.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.json({ ok: false, message: 'Enter your username and password.' });
    const [rows] = await db.query('SELECT * FROM users WHERE username = ?', [username]);
    if (rows.length === 0) return res.json({ ok: false, message: 'Wrong username or password.' });
    const match = await bcrypt.compare(password, rows[0].password);
    if (!match) return res.json({ ok: false, message: 'Wrong username or password.' });

    const user = { id: rows[0].id, username: rows[0].username, role: rows[0].role };
    req.session.regenerate(function () {
      req.session.user = user;
      res.json({ ok: true, message: 'Welcome, ' + user.username + '!', role: user.role });
    });
  } catch (err) {
    console.error(err);
    res.json({ ok: false, message: 'Something went wrong.' });
  }
});

// ---------- LOGOUT and WHO AM I ----------
app.post('/logout', (req, res) => {
  req.session.destroy(function () { res.json({ ok: true }); });
});

app.get('/me', (req, res) => {
  const u = req.session.user;
  res.json(u ? { loggedIn: true, username: u.username, role: u.role } : { loggedIn: false });
});

// ---------- SHOP SETTINGS (used by the pages) ----------
app.get('/api/meta', (req, res) => {
  res.json({ categories: CATEGORIES, districts: DISTRICTS, delivery_fee: DELIVERY_FEE, low_stock: LOW_STOCK });
});

// ---------- PRODUCTS ----------
app.get('/api/products', async (req, res) => {
  try {
    const [prods] = await db.query(
      'SELECT id, name, description, category, measure, image FROM products ORDER BY created_at DESC, id DESC'
    );
    const [vars] = await db.query(
      'SELECT id, product_id, pack_size, price, stock, sold FROM product_variants'
    );
    const byProduct = {};
    vars.forEach(function (v) {
      (byProduct[v.product_id] = byProduct[v.product_id] || []).push({
        id: v.id, pack_size: v.pack_size, price: Number(v.price), stock: v.stock, sold: v.sold
      });
    });
    res.json(prods.map(function (p) {
      const variants = (byProduct[p.id] || []).sort(function (a, b) { return sizeRank(a.pack_size) - sizeRank(b.pack_size); });
      const sold = variants.reduce(function (s, v) { return s + v.sold; }, 0);
      const total_stock = variants.reduce(function (s, v) { return s + v.stock; }, 0);
      return Object.assign({}, p, { variants: variants, sold: sold, total_stock: total_stock, fast_moving: sold >= FAST_LIMIT });
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json([]);
  }
});

app.post('/api/products', requireAdmin, uploadImage, async (req, res) => {
  const p = cleanProduct(req.body);
  const v = p.error ? { error: p.error } : cleanVariants(req.body.variants, p.measure);
  if (v.error) { removeUploaded(req.file); return res.json({ ok: false, message: v.error }); }

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();
    const image = req.file ? '/uploads/' + req.file.filename : null;
    const [result] = await conn.query(
      'INSERT INTO products (name, description, category, measure, image) VALUES (?, ?, ?, ?, ?)',
      [p.name, p.description, p.category, p.measure, image]
    );
    for (const x of v.variants) {
      await conn.query(
        'INSERT INTO product_variants (product_id, pack_size, price, stock) VALUES (?, ?, ?, ?)',
        [result.insertId, x.pack_size, x.price, x.stock]
      );
    }
    await conn.commit();
    res.json({ ok: true, message: 'Product added!' });
  } catch (err) {
    try { if (conn) await conn.rollback(); } catch (e) {}
    removeUploaded(req.file);
    console.error(err);
    res.json({ ok: false, message: 'Could not save the product.' });
  } finally {
    if (conn) conn.release();
  }
});

app.put('/api/products/:id', requireAdmin, uploadImage, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = cleanProduct(req.body);
  const v = p.error ? { error: p.error } : cleanVariants(req.body.variants, p.measure);
  if (v.error) { removeUploaded(req.file); return res.json({ ok: false, message: v.error }); }

  let conn;
  try {
    conn = await db.getConnection();
    const [rows] = await conn.query('SELECT image FROM products WHERE id = ?', [id]);
    if (rows.length === 0) { removeUploaded(req.file); return res.json({ ok: false, message: 'Product not found.' }); }
    const oldImage = rows[0].image;
    const image = req.file ? '/uploads/' + req.file.filename : oldImage;

    await conn.beginTransaction();
    await conn.query(
      'UPDATE products SET name = ?, description = ?, category = ?, measure = ?, image = ? WHERE id = ?',
      [p.name, p.description, p.category, p.measure, image, id]
    );
    // add new sizes, or update price and stock of existing sizes (the sold count is kept)
    for (const x of v.variants) {
      await conn.query(
        'INSERT INTO product_variants (product_id, pack_size, price, stock) VALUES (?, ?, ?, ?) AS new_row ' +
        'ON DUPLICATE KEY UPDATE price = new_row.price, stock = new_row.stock',
        [id, x.pack_size, x.price, x.stock]
      );
    }
    // remove sizes that were unticked
    const keep = v.variants.map(function (x) { return x.pack_size; });
    await conn.query('DELETE FROM product_variants WHERE product_id = ? AND pack_size NOT IN (?)', [id, keep]);
    await conn.commit();

    if (req.file) removeFile(oldImage);
    res.json({ ok: true, message: 'Product updated!' });
  } catch (err) {
    try { if (conn) await conn.rollback(); } catch (e) {}
    removeUploaded(req.file);
    console.error(err);
    res.json({ ok: false, message: 'Could not update the product.' });
  } finally {
    if (conn) conn.release();
  }
});

app.delete('/api/products/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const [rows] = await db.query('SELECT image FROM products WHERE id = ?', [id]);
    if (rows.length === 0) return res.json({ ok: false, message: 'Product not found.' });
    await db.query('DELETE FROM products WHERE id = ?', [id]);   // its sizes are deleted automatically
    removeFile(rows[0].image);
    res.json({ ok: true, message: 'Product deleted.' });
  } catch (err) {
    console.error(err);
    res.json({ ok: false, message: 'Could not delete the product.' });
  }
});

// ---------- PLACE AN ORDER (customer) ----------
app.post('/api/orders', requireLogin, async (req, res) => {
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

  // merge repeated items and check the numbers
  const wanted = {};
  for (const it of b.items.slice(0, 50)) {
    const vid = parseInt(it.vid, 10);
    const qty = parseInt(it.qty, 10);
    if (!(vid > 0) || !(qty >= 1) || qty > 1000) {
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
    const ids = Object.keys(wanted).map(Number).sort(function (a, b) { return a - b; });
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
      'INSERT INTO orders (user_id, customer_name, address, phone1, phone2, district, city, subtotal, delivery_fee, total) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [req.session.user.id, name, address, phone1, phone2, district, city, subtotal, DELIVERY_FEE, total]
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

// ---------- ORDERS TO PREPARE and CANCELLED (admin) ----------
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const [open] = await db.query(
      "SELECT * FROM orders WHERE status IN ('pending','paid') ORDER BY created_at ASC, id ASC LIMIT 300"
    );
    const [cancelled] = await db.query(
      "SELECT * FROM orders WHERE status = 'cancelled' ORDER BY cancelled_at DESC, id DESC LIMIT 100"
    );
    const orders = open.concat(cancelled);
    let items = [];
    if (orders.length > 0) {
      const ids = orders.map(function (o) { return o.id; });
      const [rows] = await db.query(
        'SELECT order_id, product_name, pack_size, unit_price, qty FROM order_items WHERE order_id IN (?) ORDER BY id', [ids]
      );
      items = rows;
    }
    res.json(orders.map(function (o) {
      return Object.assign({}, o, {
        receipt_no: receiptNo(o.id),
        subtotal: Number(o.subtotal), delivery_fee: Number(o.delivery_fee), total: Number(o.total),
        items: items.filter(function (i) { return i.order_id === o.id; }).map(function (i) {
          return { product_name: i.product_name, pack_size: i.pack_size, unit_price: Number(i.unit_price), qty: i.qty };
        })
      });
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json([]);
  }
});

app.post('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const action = String((req.body || {}).action || '');
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.query('SELECT status FROM orders WHERE id = ? FOR UPDATE', [id]);
    if (rows.length === 0) throw new AppError('Order not found.');
    const status = rows[0].status;
    const [items] = await conn.query('SELECT variant_id, qty FROM order_items WHERE order_id = ?', [id]);
    let message = '';

    if (action === 'paid') {
      if (status !== 'pending') throw new AppError('Only an order that is waiting for payment can be marked as paid.');
      await conn.query("UPDATE orders SET status = 'paid', paid_at = NOW() WHERE id = ?", [id]);
      message = 'Payment recorded.';

    } else if (action === 'sent') {
      if (status !== 'pending' && status !== 'paid') throw new AppError('This order can no longer be marked as sent.');
      await conn.query("UPDATE orders SET status = 'sent', sent_at = NOW() WHERE id = ?", [id]);
      for (const it of items) {
        if (it.variant_id) await conn.query('UPDATE product_variants SET sold = sold + ? WHERE id = ?', [it.qty, it.variant_id]);
      }
      message = 'Order marked as sent and saved in the Orders Book.';

    } else if (action === 'cancel') {
      if (status !== 'pending' && status !== 'paid') throw new AppError('This order can no longer be cancelled.');
      await conn.query("UPDATE orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = ?", [id]);
      for (const it of items) {
        if (it.variant_id) await conn.query('UPDATE product_variants SET stock = stock + ? WHERE id = ?', [it.qty, it.variant_id]);
      }
      message = 'Order cancelled and the stock was returned.';

    } else {
      throw new AppError('Unknown action.');
    }

    await conn.commit();
    res.json({ ok: true, message: message });
  } catch (err) {
    try { if (conn) await conn.rollback(); } catch (e) {}
    if (err instanceof AppError) return res.json({ ok: false, message: err.message });
    console.error(err);
    res.json({ ok: false, message: 'Something went wrong.' });
  } finally {
    if (conn) conn.release();
  }
});

// ---------- ORDERS BOOK: every sent order, in date order (admin) ----------
app.get('/api/admin/ledger', requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    const params = [];
    let where = "o.status = 'sent'";
    if (q) {
      const m = /^r?-?0*(\d+)$/i.exec(q);   // "R-000006", "000006" or "6" finds receipt number 6
      where += ' AND (o.customer_name LIKE ?' + (m ? ' OR o.id = ?' : '') + ')';
      params.push('%' + q.replace(/[%_\\]/g, '\\$&') + '%');
      if (m) params.push(parseInt(m[1], 10));
    }
    const [found] = await db.query(
      'SELECT o.id, o.customer_name, o.phone1, o.subtotal, o.delivery_fee, o.total, o.created_at, o.sent_at ' +
      'FROM orders o WHERE ' + where + ' ORDER BY o.sent_at DESC, o.id DESC LIMIT 2000', params
    );
    const orders = found.reverse();   // oldest first, like the pages of a book
    let items = [];
    if (orders.length > 0) {
      const ids = orders.map(function (o) { return o.id; });
      const [rows] = await db.query(
        'SELECT order_id, product_name, pack_size, unit_price, qty FROM order_items WHERE order_id IN (?) ORDER BY id', [ids]
      );
      items = rows;
    }
    res.json(orders.map(function (o) {
      return Object.assign({}, o, {
        receipt_no: receiptNo(o.id),
        subtotal: Number(o.subtotal), delivery_fee: Number(o.delivery_fee), total: Number(o.total),
        items: items.filter(function (i) { return i.order_id === o.id; }).map(function (i) {
          return { product_name: i.product_name, pack_size: i.pack_size, unit_price: Number(i.unit_price), qty: i.qty };
        })
      });
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json([]);
  }
});

// ---------- BUSINESS DASHBOARD (admin) ----------
app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  try {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(dayStart);
    weekStart.setDate(dayStart.getDate() - ((dayStart.getDay() + 6) % 7));   // Monday
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);

    function daysBack(d, n) { const x = new Date(d); x.setDate(x.getDate() - n); return x; }
    const prevMonthDays = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
    const prevMonthEnd = new Date(now.getFullYear(), now.getMonth() - 1, Math.min(now.getDate(), prevMonthDays),
      now.getHours(), now.getMinutes(), now.getSeconds());
    const prevYearStart = new Date(now.getFullYear() - 1, 0, 1);
    const prevYearEnd = new Date(now);
    prevYearEnd.setFullYear(now.getFullYear() - 1);

    // each period is compared with the same point in the period before it
    const periods = {
      today: { start: dayStart,  prevStart: daysBack(dayStart, 1),  prevEnd: daysBack(now, 1) },
      week:  { start: weekStart, prevStart: daysBack(weekStart, 7), prevEnd: daysBack(now, 7) },
      month: { start: monthStart, prevStart: new Date(now.getFullYear(), now.getMonth() - 1, 1), prevEnd: prevMonthEnd },
      year:  { start: yearStart, prevStart: prevYearStart,          prevEnd: prevYearEnd }
    };

    // only orders marked as Sent count as sales (the delivery fee is not counted)
    const [rows] = await db.query(
      "SELECT o.id AS order_id, o.sent_at, oi.product_name, oi.unit_price, oi.qty " +
      "FROM orders o JOIN order_items oi ON oi.order_id = o.id " +
      "WHERE o.status = 'sent' AND o.sent_at >= ?", [prevYearStart]
    );
    const [products] = await db.query('SELECT name FROM products');
    const lines = rows.map(function (r) {
      return { order_id: r.order_id, when: new Date(r.sent_at), name: r.product_name, qty: r.qty, amount: Number(r.unit_price) * r.qty };
    });

    function summarize(from, to) {
      const ids = new Set();
      let revenue = 0, items = 0;
      lines.forEach(function (l) {
        if (l.when >= from && l.when <= to) { ids.add(l.order_id); revenue += l.amount; items += l.qty; }
      });
      return { revenue: revenue, orders: ids.size, items: items };
    }

    const out = { generated: now.toISOString(), periods: {}, top: {}, low: {}, series: {} };
    Object.keys(periods).forEach(function (key) {
      const p = periods[key];
      const cur = summarize(p.start, now);
      const prev = summarize(p.prevStart, p.prevEnd);
      out.periods[key] = {
        revenue: cur.revenue, orders: cur.orders, items: cur.items,
        avg_order: cur.orders ? cur.revenue / cur.orders : 0,
        prev_revenue: prev.revenue, prev_orders: prev.orders,
        change_pct: prev.revenue > 0 ? Math.round((cur.revenue - prev.revenue) / prev.revenue * 100) : null
      };
      if (key === 'today') return;

      const byProduct = {};
      lines.forEach(function (l) {
        if (l.when < p.start) return;
        const b = byProduct[l.name] = byProduct[l.name] || { name: l.name, qty: 0, revenue: 0 };
        b.qty += l.qty;
        b.revenue += l.amount;
      });
      out.top[key] = Object.keys(byProduct).map(function (k) { return byProduct[k]; })
        .sort(function (a, b) { return b.qty - a.qty || b.revenue - a.revenue; }).slice(0, 5);
      // lowest sellers include products that sold nothing at all
      out.low[key] = products.map(function (pr) {
        const b = byProduct[pr.name];
        return { name: pr.name, qty: b ? b.qty : 0, revenue: b ? b.revenue : 0 };
      }).sort(function (a, b) { return a.qty - b.qty || a.revenue - b.revenue || a.name.localeCompare(b.name); }).slice(0, 5);
    });

    // charts
    const week = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (d) { return { label: d, revenue: 0 }; });
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const month = [];
    for (let i = 1; i <= daysInMonth; i++) month.push({ label: String(i), revenue: 0 });
    const year = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      .map(function (m) { return { label: m, revenue: 0 }; });
    lines.forEach(function (l) {
      const d = l.when;
      if (d >= yearStart) year[d.getMonth()].revenue += l.amount;
      if (d >= monthStart) month[d.getDate() - 1].revenue += l.amount;
      if (d >= weekStart) week[(d.getDay() + 6) % 7].revenue += l.amount;
    });
    out.series = { week: week, month: month, year: year };
    out.marks = { week: (now.getDay() + 6) % 7, month: now.getDate() - 1, year: now.getMonth() };

    // restock alerts: low stock, or stock that will run out within about 10 days at the last 30 days' pace
    const thirty = new Date(now.getTime() - 30 * 86400000);
    const [stockRows] = await db.query(
      "SELECT p.name, p.category, v.pack_size, v.stock, COALESCE(s.sold30, 0) AS sold30 " +
      "FROM product_variants v JOIN products p ON p.id = v.product_id " +
      "LEFT JOIN (SELECT oi.variant_id, SUM(oi.qty) AS sold30 FROM order_items oi JOIN orders o ON o.id = oi.order_id " +
      "WHERE o.status = 'sent' AND o.sent_at >= ? GROUP BY oi.variant_id) s ON s.variant_id = v.id", [thirty]
    );
    const levelRank = { out: 0, low: 1, soon: 2 };
    out.restock = stockRows.map(function (r) {
      const sold30 = Number(r.sold30);
      const daily = sold30 / 30;
      const days_left = daily > 0 ? Math.floor(r.stock / daily) : null;
      const level = r.stock <= 0 ? 'out'
                  : r.stock <= LOW_STOCK ? 'low'
                  : (days_left !== null && days_left <= 10) ? 'soon' : null;
      return {
        name: r.name, category: r.category, pack_size: r.pack_size, stock: r.stock, sold30: sold30,
        days_left: days_left, level: level,
        suggested: daily > 0 ? Math.max(Math.ceil(daily * 30) - r.stock, 0) : null
      };
    }).filter(function (r) { return r.level; }).sort(function (a, b) {
      if (levelRank[a.level] !== levelRank[b.level]) return levelRank[a.level] - levelRank[b.level];
      const ad = a.days_left === null ? 1e9 : a.days_left, bd = b.days_left === null ? 1e9 : b.days_left;
      return ad - bd || a.stock - b.stock;
    });
    out.low_stock = LOW_STOCK;

    // order processing
    const [pipe] = await db.query(
      "SELECT status, COUNT(*) AS n, COALESCE(SUM(total), 0) AS amount FROM orders WHERE status IN ('pending','paid') GROUP BY status"
    );
    out.pipeline = { pending: { n: 0, amount: 0 }, paid: { n: 0, amount: 0 } };
    pipe.forEach(function (r) { out.pipeline[r.status] = { n: Number(r.n), amount: Number(r.amount) }; });
    const [waiting] = await db.query(
      "SELECT id, customer_name, status, total, created_at FROM orders WHERE status IN ('pending','paid') ORDER BY created_at ASC LIMIT 8"
    );
    out.waiting = waiting.map(function (w) {
      return { id: w.id, receipt_no: receiptNo(w.id), customer_name: w.customer_name, status: w.status, total: Number(w.total), created_at: w.created_at };
    });
    const [canc] = await db.query("SELECT COUNT(*) AS n FROM orders WHERE status = 'cancelled' AND cancelled_at >= ?", [monthStart]);
    out.cancelled_month = Number(canc[0].n);

    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, message: 'Could not load the dashboard.' });
  }
});

// ---------- classes and appointments (added in the next step) ----------
if (fs.existsSync(path.join(__dirname, 'classes-appointments.js'))) {
  require('./classes-appointments')(app, db, { requireAdmin: requireAdmin, requireLogin: requireLogin, AppError: AppError });
}

app.listen(3000, () => console.log('Open http://localhost:3000'));