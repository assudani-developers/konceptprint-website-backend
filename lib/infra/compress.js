import zlib from 'zlib';

const COMPRESSIBLE = /json|text|javascript|xml|svg/i;

export function compressionMiddleware({ thresholdBytes = 1024 } = {}) {
  return (req, res, next) => {
    const ae = String(req.headers['accept-encoding'] || '');
    const useGzip = /\bgzip\b/i.test(ae);
    if (!useGzip || req.method === 'HEAD') return next();

    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (res.headersSent) return origJson(body);
      try {
        const raw = Buffer.from(JSON.stringify(body), 'utf8');
        if (raw.length < thresholdBytes) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          return res.send(raw);
        }
        const gz = zlib.gzipSync(raw, { level: 6 });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(gz.length));
        return res.end(gz);
      } catch {
        return origJson(body);
      }
    };

    const origSend = res.send.bind(res);
    res.send = (body) => {
      if (res.headersSent || res.getHeader('Content-Encoding')) return origSend(body);
      const ct = String(res.getHeader('Content-Type') || '');
      if (!COMPRESSIBLE.test(ct) && typeof body !== 'string') return origSend(body);
      const buf = Buffer.isBuffer(body) ? body : typeof body === 'string' ? Buffer.from(body, 'utf8') : null;
      if (!buf || buf.length < thresholdBytes) return origSend(body);
      try {
        const gz = zlib.gzipSync(buf, { level: 6 });
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(gz.length));
        return res.end(gz);
      } catch {
        return origSend(body);
      }
    };

    next();
  };
}
