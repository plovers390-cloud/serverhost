const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const ffmpegStatic = require('ffmpeg-static');

let client;
(async () => {
    const { default: WebTorrent } = await import('webtorrent');
    client = new WebTorrent();
})();

// Ensure HLS temp directory exists
const HLS_DIR = path.join(__dirname, 'hls_temp');
if (!fs.existsSync(HLS_DIR)) {
    fs.mkdirSync(HLS_DIR, { recursive: true });
}

// Helper: Extract Google Drive ID and create direct download link
function getDriveDirectLink(url) {
    const match = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || url.match(/id=([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
        return `https://drive.google.com/uc?export=download&id=${match[1]}`;
    }
    return url;
}

// Track active transcode processes
const activeTranscodes = new Map();

router.post('/', async (req, res) => {
    try {
        let { link } = req.body;
        if (!link) return res.status(400).json({ error: 'Video link is required' });

        link = link.trim();

        // 1. WebTorrent (Magnet / Torrent URL)
        if (link.startsWith('magnet:') || link.endsWith('.torrent')) {
            client.add(link, (torrent) => {
                // Find the largest file (likely the video)
                const file = torrent.files.reduce((a, b) => a.length > b.length ? a : b);

                // WebTorrent does not have a built in simple createWebServer in modern versions that is easy to expose like this,
                // But we can create a custom route that streams it directly
                const streamUrl = `/api/stream/torrent/${torrent.infoHash}/${encodeURIComponent(file.name)}`;

                return res.json({
                    type: 'torrent',
                    url: streamUrl,
                    message: `Streaming from torrent: ${file.name}`
                });
            });
            return;
        }

        // 2. Google Drive Links
        if (link.includes('drive.google.com')) {
            const directLink = getDriveDirectLink(link);
            return res.json({ type: 'drive', url: directLink });
        }

        // 3. Native browser formats (MP4, WebM) or M3U8
        if (link.includes('.mp4') || link.includes('.webm') || link.includes('.m3u8')) {
            return res.json({ type: 'direct', url: link });
        }

        // 4. Fallback/Unsupported Formats (MKV, TS, AVI) -> Transcode to HLS using FFmpeg
        const sessionId = uuidv4();
        const sessionDir = path.join(HLS_DIR, sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });

        const m3u8Path = path.join(sessionDir, 'stream.m3u8');
        const hlsUrl = `/hls/${sessionId}/stream.m3u8`;

        console.log(`[FFmpeg] Starting live transcode for: ${link}`);

        const ffmpegPath = ffmpegStatic || 'ffmpeg';
        const ffmpeg = spawn(ffmpegPath, [
            '-i', link,
            '-c:v', 'libx264',
            '-preset', 'veryfast',  // Fast encoding for live
            '-crf', '28',           // Reasonable quality/bitrate
            '-c:a', 'aac',
            '-b:a', '128k',
            '-f', 'hls',
            '-hls_time', '6',       // 6 second chunks
            '-hls_list_size', '0',  // Keep all chunks
            '-hls_segment_filename', path.join(sessionDir, 'segment_%03d.ts'),
            m3u8Path
        ]);

        activeTranscodes.set(sessionId, ffmpeg);

        ffmpeg.stderr.on('data', (data) => {
            // Uncomment to debug FFmpeg
            // console.log(`[FFmpeg ${sessionId}]: ${data}`);
        });

        ffmpeg.on('close', (code) => {
            console.log(`[FFmpeg] Transcode ${sessionId} finished with code ${code}`);
            activeTranscodes.delete(sessionId);
            // Optionally, we could schedule cleanup of sessionDir after some time
        });

        // We need to wait until the m3u8 file is actually created by FFmpeg before returning the URL
        let attempts = 0;
        const checkReady = setInterval(() => {
            if (fs.existsSync(m3u8Path)) {
                clearInterval(checkReady);
                return res.json({ type: 'hls_transcode', url: hlsUrl });
            }
            attempts++;
            if (attempts > 30) { // Wait up to 15 seconds (500ms * 30)
                clearInterval(checkReady);
                ffmpeg.kill();
                if (!res.headersSent) {
                    return res.status(500).json({ error: 'Failed to start transcode (timeout)' });
                }
            }
        }, 500);

    } catch (err) {
        console.error('Stream Engine Error:', err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Endpoint to stream WebTorrent files
router.get('/torrent/:infoHash/:filename', (req, res) => {
    const { infoHash, filename } = req.params;
    const torrent = client.get(infoHash);

    if (!torrent) return res.status(404).send('Torrent not found');

    const file = torrent.files.find(f => f.name === decodeURIComponent(filename));
    if (!file) return res.status(404).send('File not found in torrent');

    const range = req.headers.range;
    if (!range) {
        res.writeHead(200, {
            'Content-Length': file.length,
            'Content-Type': 'video/mp4' // Best guess
        });
        file.createReadStream().pipe(res);
        return;
    }

    const positions = range.replace(/bytes=/, "").split("-");
    const start = parseInt(positions[0], 10);
    const end = positions[1] ? parseInt(positions[1], 10) : file.length - 1;
    const chunksize = (end - start) + 1;

    res.writeHead(206, {
        "Content-Range": "bytes " + start + "-" + end + "/" + file.length,
        "Accept-Ranges": "bytes",
        "Content-Length": chunksize,
        "Content-Type": "video/mp4"
    });

    file.createReadStream({ start, end }).pipe(res);
});

module.exports = {
    router,
    HLS_DIR
};
