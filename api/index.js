const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const multer = require('multer');
require('dotenv').config();

/**
 * Gera um slug SEO a partir de um texto.
 * Ex: "Como o CACS ajuda crianças" → "como-o-cacs-ajuda-criancas"
 */
function slugify(text) {
  return String(text || '')
    .normalize('NFD')                        // decompõe acentos
    .replace(/[\u0300-\u036f]/g, '')         // remove diacríticos
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')           // remove chars especiais
    .replace(/[\s_]+/g, '-')                 // espaços e underscores → hífen
    .replace(/-+/g, '-')                     // hífens múltiplos → um só
    .replace(/^-+|-+$/g, '');               // remove hífens nas pontas
}

/**
 * Garante que o slug seja único no banco.
 * Se já existir, acrescenta -2, -3, etc.
 */
async function uniqueSlug(pool, baseSlug, excludeId = null) {
  let slug = baseSlug;
  let attempt = 1;
  while (true) {
    const query = excludeId
      ? 'SELECT id FROM posts WHERE slug = ? AND id != ? LIMIT 1'
      : 'SELECT id FROM posts WHERE slug = ? LIMIT 1';
    const params = excludeId ? [slug, excludeId] : [slug];
    const [rows] = await pool.query(query, params);
    if (rows.length === 0) return slug;
    attempt++;
    slug = `${baseSlug}-${attempt}`;
  }
}

/**
 * Faz upload de uma imagem (base64 ou buffer) para o Cloudinary.
 * Retorna a URL segura ou null em caso de erro.
 */
// Diagnostico: diz se as credenciais existem, sem revelar valor algum.
// Serve para conferir a configuracao do servidor sem acesso ao painel da Vercel.
function cloudinaryConfigurado() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  );
}

async function uploadImageToCloudinary(source, publicId) {
  try {
    const { v2: cloudinary } = require('cloudinary');
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });
    const result = await cloudinary.uploader.upload(source, {
      public_id: publicId,
      folder: 'cacs-blog',
      overwrite: true,
      resource_type: 'image',
    });
    return result.secure_url;
  } catch (e) {
    console.error('Erro ao fazer upload para Cloudinary:', e.message);
    return null;
  }
}

const app = express();
const port = process.env.PORT || 3000;

// Configuração do MySQL
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  supportBigNumbers: true,
  bigNumberStrings: true,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

app.use(cors());
// Aumentar limites para aceitar imagens em base64 enviadas no corpo JSON
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

const storage = multer.memoryStorage();
const upload = multer({ storage: storage });

// --- ROTA DE TESTE (PING) ---
app.get(['/api/health', '/health'], async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT NOW() as now');
    const [postsCount] = await pool.query('SELECT count(*) as count FROM posts');
    res.json({ 
      status: 'ok', 
      database: 'connected (MySQL)', 
      db_time: rows[0].now,
      total_posts_in_db: postsCount[0].count,
      cloudinary: cloudinaryConfigurado() ? 'configurado' : 'NAO CONFIGURADO',
      admin_auth: adminAuthConfigurada() ? 'configurada' : 'NAO CONFIGURADA',
      timestamp: new Date() 
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// Cache em memória para posts (evita query ao MySQL a cada request)
const postsCache = {
  data: null,
  timestamp: 0,
  TTL: 60 * 1000 // 60 segundos
};

// --- MAPA DO SITE (sitemap.xml) ---
// Gerado a cada requisicao para que os artigos novos entrem sozinhos.
// Paginas internas (painel, modelos, dashboard de SEO) ficam de fora.
const SITE_BASE_URL = 'https://cacs-cairbarschutel.org.br';
const PAGINAS_PUBLICAS = [
  ['/', '1.0'],
  ['/pages/cacs.html', '0.8'],
  ['/pages/cdi.html', '0.8'],
  ['/pages/acolhimento.html', '0.8'],
  ['/pages/bilingue.html', '0.8'],
  ['/pages/cedesp.html', '0.8'],
  ['/pages/florescer.html', '0.8'],
  ['/pages/brecho.html', '0.8'],
  ['/pages/campanha-fome.html', '0.8'],
  ['/pages/doacao.html', '0.9'],
  ['/pages/nfp.html', '0.9'],
  ['/pages/voluntario.html', '0.7'],
  ['/pages/transparencia.html', '0.7'],
  ['/pages/agenda.html', '0.6'],
  ['/pages/blog.html', '0.9']
];

function escaparXml(valor) {
  return String(valor)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function dataIso(valor) {
  const d = valor ? new Date(valor) : null;
  return d && !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

app.get(['/sitemap.xml', '/api/sitemap.xml'], async (req, res) => {
  const entradas = PAGINAS_PUBLICAS.map(([caminho, prioridade]) => ({
    loc: SITE_BASE_URL + caminho,
    prioridade,
    lastmod: null
  }));

  try {
    const [linhas] = await pool.query(
      "SELECT slug, created_at, published_at FROM posts WHERE status = 'published' AND slug IS NOT NULL AND slug <> '' ORDER BY created_at DESC"
    );
    linhas.forEach((linha) => {
      entradas.push({
        loc: `${SITE_BASE_URL}/pages/blog-post.html?slug=${encodeURIComponent(linha.slug)}`,
        prioridade: '0.7',
        lastmod: dataIso(linha.published_at || linha.created_at)
      });
    });
  } catch (error) {
    // Sem os artigos o mapa ainda vale para as paginas fixas.
    console.error('Sitemap: falha ao listar posts:', error.message);
  }

  const corpo = entradas.map((e) => {
    const lastmod = e.lastmod ? `\n    <lastmod>${e.lastmod}</lastmod>` : '';
    return `  <url>\n    <loc>${escaparXml(e.loc)}</loc>${lastmod}\n    <priority>${e.prioridade}</priority>\n  </url>`;
  }).join('\n');

  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${corpo}\n</urlset>\n`);
});

// --- AUTENTICACAO ADMINISTRATIVA ---
// Credenciais vivem apenas em variaveis de ambiente. Sem elas, as rotas de
// escrita respondem 503 em vez de ficarem abertas.
const crypto = require('crypto');

const ADMIN_ID = process.env.ADMIN_ID || 'ADM-CA01';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || '';
const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

function adminAuthConfigurada() {
  return Boolean(ADMIN_PASSWORD && ADMIN_TOKEN_SECRET);
}

// Compara via digest para que o tempo de resposta nao revele o tamanho do segredo.
function comparaSegredo(a, b) {
  const ha = crypto.createHash('sha256').update(String(a == null ? '' : a)).digest();
  const hb = crypto.createHash('sha256').update(String(b == null ? '' : b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function assinaToken(adminId) {
  const payload = Buffer.from(JSON.stringify({ adminId, exp: Date.now() + ADMIN_TOKEN_TTL_MS })).toString('base64url');
  const assinatura = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${assinatura}`;
}

function verificaToken(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') === -1) return null;
  const [payload, assinatura] = token.split('.');
  const esperada = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(payload).digest('base64url');
  if (!comparaSegredo(assinatura, esperada)) return null;
  try {
    const dados = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!dados.exp || dados.exp < Date.now()) return null;
    return dados;
  } catch (e) {
    return null;
  }
}

function requireAdmin(req, res, next) {
  if (!adminAuthConfigurada()) {
    return res.status(503).json({
      error: 'Autenticacao administrativa nao configurada no servidor. Defina ADMIN_PASSWORD e ADMIN_TOKEN_SECRET nas variaveis de ambiente.'
    });
  }
  const cabecalho = req.headers.authorization || '';
  const token = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7) : null;
  const dados = verificaToken(token);
  if (!dados) {
    return res.status(401).json({ error: 'Sessao administrativa invalida ou expirada. Entre novamente no painel.' });
  }
  req.admin = dados;
  next();
}

app.post(['/api/admin/login', '/admin/login'], async (req, res) => {
  if (!adminAuthConfigurada()) {
    return res.status(503).json({
      error: 'Autenticacao administrativa nao configurada no servidor. Defina ADMIN_PASSWORD e ADMIN_TOKEN_SECRET nas variaveis de ambiente.'
    });
  }
  const id = (req.body && req.body.id) || '';
  const password = (req.body && req.body.password) || '';
  const idConfere = comparaSegredo(String(id).trim().toUpperCase(), String(ADMIN_ID).trim().toUpperCase());
  const senhaConfere = comparaSegredo(password, ADMIN_PASSWORD);
  if (!idConfere || !senhaConfere) {
    return res.status(401).json({ error: 'ID ou senha incorretos.' });
  }
  res.json({ token: assinaToken(ADMIN_ID), adminId: ADMIN_ID, expiresIn: ADMIN_TOKEN_TTL_MS });
});

// --- ROTAS DE POSTS ---

app.get(['/api/posts', '/posts'], async (req, res) => {
  const { status, limit, fields } = req.query;
  
  // Usar cache apenas para a query mais comum (todos os posts publicados, sem limit específico)
  const useCache = !limit && !fields && status === 'published';
  const now = Date.now();

  if (useCache && postsCache.data && (now - postsCache.timestamp) < postsCache.TTL) {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    res.setHeader('X-Cache', 'HIT');
    return res.json(postsCache.data);
  }

  try {
    let selectCols = '*';
    if (fields === 'summary') {
      selectCols = 'id, title, slug, description, image, author, status, created_at, published_at';
    }

    let query = `SELECT ${selectCols} FROM posts`;
    const params = [];

    if (status) {
      query += ' WHERE status = ?';
      params.push(status);
    }

    query += ' ORDER BY created_at DESC';

    const parsedLimit = parseInt(limit, 10);
    if (!isNaN(parsedLimit) && parsedLimit > 0) {
      query += ' LIMIT ?';
      params.push(parsedLimit);
    }

    const [rows] = await pool.query(query, params);

    // Salvar no cache se for a query padrão de posts publicados
    if (useCache) {
      postsCache.data = rows;
      postsCache.timestamp = now;
    }

    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    res.setHeader('X-Cache', 'MISS');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rota por slug — deve vir ANTES da rota por :id para não conflitar
app.get(['/api/posts/slug/:slug', '/posts/slug/:slug'], async (req, res) => {
  const { slug } = req.params;
  try {
    const [rows] = await pool.query('SELECT * FROM posts WHERE slug = ?', [slug]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Post não encontrado' });
    }
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get(['/api/posts/:id', '/posts/:id'], async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query('SELECT * FROM posts WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Post não encontrado' });
    }
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(['/api/posts', '/posts'], requireAdmin, upload.single('image'), async (req, res) => {
  const { title, description, content, author, status } = req.body;
  const postId = req.body.id || Date.now();

  // Gerar slug único a partir do título
  const baseSlug = slugify(title || `post-${postId}`);
  const slug = await uniqueSlug(pool, baseSlug);

  // Determinar URL/imagem
  let imageUrl = null;
  let imageUploadFailed = false;
  if (req.file && req.file.buffer) {
    const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
    imageUrl = await uploadImageToCloudinary(dataUri, `post-${postId}-cover`);
    if (!imageUrl) imageUploadFailed = true;
  } else if (typeof req.body.image === 'string' && req.body.image) {
    if (req.body.image.startsWith('data:')) {
      imageUrl = await uploadImageToCloudinary(req.body.image, `post-${postId}-cover`);
      if (!imageUrl) imageUploadFailed = true;
    } else {
      imageUrl = req.body.image;
    }
  }

  try {
    await pool.query(
      'INSERT INTO posts (id, title, slug, description, content, image, author, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())',
      [postId, title, slug, description, content, imageUrl, author, status || 'draft']
    );
    
    const [newPost] = await pool.query('SELECT * FROM posts WHERE id = ?', [postId]);
    res.status(201).json(imageUploadFailed ? { ...newPost[0], imageUploadFailed: true } : newPost[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put(['/api/posts/:id', '/posts/:id'], requireAdmin, upload.single('image'), async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query('SELECT * FROM posts WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Post não encontrado' });
    }
    const existing = rows[0];
    const title = req.body.title !== undefined ? req.body.title : existing.title;
    const description = req.body.description !== undefined ? req.body.description : existing.description;
    const content = req.body.content !== undefined ? req.body.content : existing.content;
    const author = req.body.author !== undefined ? req.body.author : existing.author;
    const status = req.body.status !== undefined ? req.body.status : existing.status;
    const published_at = req.body.published_at !== undefined ? req.body.published_at : existing.published_at;

    // Regenerar slug se o título mudou
    let slug = existing.slug;
    if (req.body.title !== undefined && req.body.title !== existing.title) {
      const baseSlug = slugify(title || `post-${id}`);
      slug = await uniqueSlug(pool, baseSlug, id);
    }
    // Gerar slug para posts antigos que ainda não têm slug
    if (!slug) {
      const baseSlug = slugify(title || `post-${id}`);
      slug = await uniqueSlug(pool, baseSlug, id);
    }
    
    let imageUrl = existing.image;
    let imageUploadFailed = false;
    if (req.file && req.file.buffer) {
      const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
      const uploaded = await uploadImageToCloudinary(dataUri, `post-${id}-cover`);
      if (uploaded) imageUrl = uploaded; else imageUploadFailed = true;
    } else if (req.body.image !== undefined) {
      if (typeof req.body.image === 'string' && req.body.image.startsWith('data:')) {
        const uploaded = await uploadImageToCloudinary(req.body.image, `post-${id}-cover`);
        if (uploaded) imageUrl = uploaded; else imageUploadFailed = true;
      } else {
        imageUrl = req.body.image || null;
      }
    }

    await pool.query(
      'UPDATE posts SET title = ?, slug = ?, description = ?, content = ?, image = ?, author = ?, status = ?, published_at = ?, updated_at = NOW() WHERE id = ?',
      [title, slug, description, content, imageUrl, author, status, published_at, id]
    );

    const [updatedPost] = await pool.query('SELECT * FROM posts WHERE id = ?', [id]);
    res.json(imageUploadFailed ? { ...updatedPost[0], imageUploadFailed: true } : updatedPost[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete(['/api/posts/:id', '/posts/:id'], requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query('SELECT * FROM posts WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Post não encontrado' });
    }
    await pool.query('DELETE FROM posts WHERE id = ?', [id]);
    res.json({ message: 'Post deletado com sucesso', id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// Rota para upload de imagens (compatibilidade com frontend storage.upload)
app.post(['/api/upload', '/upload'], requireAdmin, upload.single('image'), async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado' });
  }

  try {
    // Tenta upload para o Cloudinary primeiro (suporta ambiente serverless sem disco gravável)
    const base64 = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
    const cloudUrl = await uploadImageToCloudinary(base64, `upload-${Date.now()}`);
    if (cloudUrl) {
      return res.json({ data: { publicUrl: cloudUrl }, error: null });
    }

    const path = require('path');
    const fs = require('fs');
    const uploadsDir = path.join(__dirname, '..', 'assets', 'img', 'uploads');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    const fileName = `${Date.now()}-${req.file.originalname}`.replace(/\s+/g, '_');
    const filePath = path.join(uploadsDir, fileName);
    fs.writeFileSync(filePath, req.file.buffer);

    const host = req.get('host');
    const protocol = req.protocol;
    const publicUrl = `${protocol}://${host}/assets/img/uploads/${fileName}`;

    return res.json({ data: { publicUrl }, error: null });
  } catch (e) {
    console.error('Erro ao salvar upload:', e);
    return res.status(500).json({ error: e.message });
  }
});


// --- ROTAS DE HOME CONTENT ---

app.get(['/api/home-content', '/home-content', '/api/api/home-content'], async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    const { sections } = req.query;
    let rows;
    if (sections) {
      const keys = sections.split(',').map(s => s.trim()).filter(Boolean);
      if (keys.length) {
        const placeholders = keys.map(() => '?').join(',');
        [rows] = await pool.query(`SELECT * FROM home_content WHERE section IN (${placeholders})`, keys);
      } else {
        [rows] = await pool.query('SELECT * FROM home_content');
      }
    } else {
      [rows] = await pool.query('SELECT * FROM home_content');
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(['/api/home-content', '/home-content', '/api/api/home-content'], requireAdmin, upload.single('image'), async (req, res) => {
  if (!req.body || !req.body.section) {
    return res.status(400).json({ error: 'Campo "section" é obrigatório' });
  }

  const { section, title, description } = req.body;
  const imageUrl = req.body.image_url || null;

  try {
    const [result] = await pool.query(
      'INSERT INTO home_content (section, title, description, image_url, updated_at) VALUES (?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE title = ?, description = ?, image_url = ?, updated_at = NOW()',
      [section, title, description, imageUrl, title, description, imageUrl]
    );
    
    const [updatedRow] = await pool.query('SELECT * FROM home_content WHERE section = ?', [section]);
    res.json(updatedRow[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ROTAS DE PÁGINAS LIVRES (site_pages) ---

// Inicializa a tabela site_pages se não existir
async function ensureSitePagesTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS site_pages (
        id BIGINT PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        slug VARCHAR(255) NOT NULL UNIQUE,
        description TEXT,
        content LONGTEXT,
        image VARCHAR(500),
        status ENUM('draft','published') DEFAULT 'draft',
        created_at DATETIME DEFAULT NOW(),
        updated_at DATETIME DEFAULT NOW() ON UPDATE NOW()
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (e) {
    console.error('Erro ao criar tabela site_pages:', e.message);
  }
}
ensureSitePagesTable();

// GET /api/site-pages — lista todas as páginas
app.get(['/api/site-pages', '/site-pages'], async (req, res) => {
  try {
    const { status } = req.query;
    let query = 'SELECT id, title, slug, description, image, status, created_at, updated_at FROM site_pages';
    const params = [];
    if (status) { query += ' WHERE status = ?'; params.push(status); }
    query += ' ORDER BY created_at DESC';
    const [rows] = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/site-pages/slug/:slug — busca página pelo slug
app.get(['/api/site-pages/slug/:slug', '/site-pages/slug/:slug'], async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM site_pages WHERE slug = ?', [req.params.slug]);
    if (!rows.length) return res.status(404).json({ error: 'Página não encontrada' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/site-pages/:id — busca página pelo id
app.get(['/api/site-pages/:id', '/site-pages/:id'], async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM site_pages WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Página não encontrada' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/site-pages — criar nova página
app.post(['/api/site-pages', '/site-pages'], requireAdmin, async (req, res) => {
  const { title, description, content, image, status } = req.body;
  const id = Date.now();
  const baseSlug = slugify(title || `pagina-${id}`);
  const slug = await uniqueSlugForPages(pool, baseSlug);
  try {
    await pool.query(
      'INSERT INTO site_pages (id, title, slug, description, content, image, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, title, slug, description || '', content || '', image || null, status || 'draft']
    );
    const [row] = await pool.query('SELECT * FROM site_pages WHERE id = ?', [id]);
    res.status(201).json(row[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/site-pages/:id — atualizar página
app.put(['/api/site-pages/:id', '/site-pages/:id'], requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query('SELECT * FROM site_pages WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Página não encontrada' });
    const existing = rows[0];
    const title = req.body.title !== undefined ? req.body.title : existing.title;
    const description = req.body.description !== undefined ? req.body.description : existing.description;
    const content = req.body.content !== undefined ? req.body.content : existing.content;
    const image = req.body.image !== undefined ? req.body.image : existing.image;
    const status = req.body.status !== undefined ? req.body.status : existing.status;

    // Regenerar slug se título mudou
    let slug = existing.slug;
    if (req.body.title !== undefined && req.body.title !== existing.title) {
      slug = await uniqueSlugForPages(pool, slugify(title), id);
    }

    await pool.query(
      'UPDATE site_pages SET title = ?, slug = ?, description = ?, content = ?, image = ?, status = ?, updated_at = NOW() WHERE id = ?',
      [title, slug, description, content, image, status, id]
    );
    const [updated] = await pool.query('SELECT * FROM site_pages WHERE id = ?', [id]);
    res.json(updated[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/site-pages/:id
app.delete(['/api/site-pages/:id', '/site-pages/:id'], requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id FROM site_pages WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Página não encontrada' });
    await pool.query('DELETE FROM site_pages WHERE id = ?', [req.params.id]);
    res.json({ message: 'Página removida', id: req.params.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Slug único para site_pages (separado de posts)
async function uniqueSlugForPages(pool, baseSlug, excludeId = null) {
  let slug = baseSlug;
  let attempt = 1;
  while (true) {
    const query = excludeId
      ? 'SELECT id FROM site_pages WHERE slug = ? AND id != ? LIMIT 1'
      : 'SELECT id FROM site_pages WHERE slug = ? LIMIT 1';
    const params = excludeId ? [slug, excludeId] : [slug];
    const [rows] = await pool.query(query, params);
    if (!rows.length) return slug;
    attempt++;
    slug = `${baseSlug}-${attempt}`;
  }
}

if (process.env.NODE_ENV !== 'production') {
  app.listen(port, () => {
    console.log(`🚀 Servidor MySQL rodando em http://localhost:${port}`);
  });
}

module.exports = app;
