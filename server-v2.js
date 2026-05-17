require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const Groq = require('groq-sdk');
const RAGEngine = require('./lib/rag');
const DatasetManager = require('./lib/dataset');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('public'));

const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY
});

const ragEngine = new RAGEngine();
const datasetManager = new DatasetManager();

let client = null;
let qrCodeData = null;
let isReady = false;
let isCleaning = false;
let isInitializing = false;

const handledMessageIds = new Set();
const knowledgeFile = path.join(__dirname, 'knowledge.json');
const behaviorFile = path.join(__dirname, 'config', 'behavior.json');

// Initialize knowledge file if not exists
if (!fs.existsSync(knowledgeFile)) {
    fs.writeFileSync(knowledgeFile, JSON.stringify({
        keywords: {},
        responses: {}
    }, null, 2));
}

function loadKnowledge() {
    try {
        const data = fs.readFileSync(knowledgeFile, 'utf8');
        return JSON.parse(data);
    } catch (error) {
        console.error('Error loading knowledge:', error);
        return { keywords: {}, responses: {} };
    }
}

function saveKnowledge(data) {
    try {
        fs.writeFileSync(knowledgeFile, JSON.stringify(data, null, 2));
        ragEngine.clearCache();
        return true;
    } catch (error) {
        console.error('Error saving knowledge:', error);
        return false;
    }
}

function loadBehavior() {
    try {
        if (!fs.existsSync(behaviorFile)) return null;
        const content = fs.readFileSync(behaviorFile, 'utf8');
        return JSON.parse(content);
    } catch (error) {
        console.error('Error loading behavior config:', error.message);
        return null;
    }
}

function saveBehavior(obj) {
    try {
        fs.mkdirSync(path.dirname(behaviorFile), { recursive: true });
        fs.writeFileSync(behaviorFile, JSON.stringify(obj, null, 2));
        return true;
    } catch (error) {
        console.error('Error saving behavior config:', error.message);
        return false;
    }
}

async function getAIResponse(message, contextItems = [], behavior = null) {
    try {
        const contextBlock = ragEngine.buildContextBlock(contextItems);
        if (!behavior) {
            behavior = loadBehavior() || {
                system_instructions: 'Jawab hanya berdasarkan konteks yang diberikan. Jika tidak ada jawaban, tampilkan fallback.',
                fallback_response: 'Mohon maaf, untuk item itu belum ada di toko kami.',
                max_sentences: 2,
                language: 'id'
            };
        }

        // Jika tidak ada konteks yang relevan, kembalikan fallback tanpa memanggil LLM
        if (!contextBlock || contextItems.length === 0) {
            return behavior.fallback_response || 'Mohon maaf, untuk item itu belum ada di toko kami.';
        }

        const systemParts = [];
        if (behavior.system_instructions) systemParts.push(behavior.system_instructions);
        systemParts.push(`Jawab hanya menggunakan konteks berikut. Jika konteks tidak memadai, jawab: ${behavior.fallback_response}`);
        systemParts.push(`Jawab maksimal ${behavior.max_sentences || 2} kalimat. Bahasa: ${behavior.language || 'id'}.`);

        const systemMessage = systemParts.join(' ');
        const userMessage = `Konteks:\n${contextBlock}\n\nPertanyaan: ${message}`;

        const completion = await groq.chat.completions.create({
            messages: [
                { role: 'system', content: systemMessage },
                { role: 'user', content: userMessage }
            ],
            model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
            max_tokens: Number(process.env.GROQ_MAX_TOKENS || 200),
            temperature: 0.1
        });

        return completion.choices[0].message.content;
    } catch (error) {
        console.error('Error getting AI response:', error.message);
        return null;
    }
}

async function startBot() {
    if (isReady || isInitializing) {
        return { success: false, message: 'Bot sudah berjalan atau sedang dimulai' };
    }
    if (isCleaning) {
        return { success: false, message: 'Bot sedang dihentikan, harap tunggu' };
    }

    isInitializing = true;
    try {
        const clientInstance = initializeClient();
        await clientInstance.initialize();
        isInitializing = false;
        return { success: true, message: 'Bot dimulai, silakan scan QR code' };
    } catch (error) {
        isInitializing = false;
        client = null;
        qrCodeData = null;
        isCleaning = false;
        throw error;
    }
}

function initializeClient() {
    if (client) return client;
    client = new Client({
        authStrategy: new LocalAuth({ clientId: 'whatsapp-bot' }),
        puppeteer: {
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-web-resources',
                '--disable-sync',
                '--disable-translate',
                '--disable-extensions',
                '--disable-default-apps',
                '--disable-component-extensions-with-background-pages'
            ],
            timeout: 120000
        }
    });

    client.on('qr', (qr) => {
        console.log('📱 QR Code Generated');
        qrCodeData = qr;
        qrcode.generate(qr, { small: true });
    });

    client.on('ready', () => {
        console.log('✅ Bot is ready!');
        isReady = true;
        isCleaning = false;
    });

    client.on('authenticated', () => {
        console.log('🔐 Client authenticated');
    });

    client.on('disconnected', (reason) => {
        console.log('❌ Client disconnected:', reason);
        isReady = false;
        client = null;
    });

    const handleIncomingMessage = async (msg, eventName) => {
        try {
            const messageId = msg && msg.id && msg.id._serialized ? msg.id._serialized : null;
            if (messageId) {
                if (handledMessageIds.has(messageId)) return;
                handledMessageIds.add(messageId);
                setTimeout(() => handledMessageIds.delete(messageId), 5 * 60 * 1000);
            }

            if (msg.fromMe) return;

            const isPersonalChat = msg.from.endsWith('@c.us') || msg.from.endsWith('@lid');
            const isNotStatus = !msg.from.endsWith('@status');
            if (!isPersonalChat || !isNotStatus) return;

            console.log(`📩 Message from ${msg.from}: ${msg.body}`);

            try {
                await msg.getChat().then(chat => chat.sendStateTyping());
            } catch (e) {
                console.log('Note: Cannot show typing indicator');
            }

            const knowledge = loadKnowledge();
            const keyword = msg.body.toLowerCase().trim();

            if (knowledge.responses[keyword]) {
                await msg.reply(knowledge.responses[keyword]);
                console.log('⭐ Replied with FAQ keyword match');
            } else {
                const allDocuments = datasetManager.getAllDocuments();
                const contextItems = ragEngine.retrieveContext(
                    msg.body,
                    allDocuments,
                    Number(process.env.RAG_TOP_K || 3)
                );

                try {
                    const behavior = loadBehavior();
                    const timeoutPromise = new Promise((_, reject) =>
                        setTimeout(() => reject(new Error('AI response timeout')), 15000)
                    );

                    const aiResponse = await Promise.race([
                        getAIResponse(msg.body, contextItems, behavior),
                        timeoutPromise
                    ]);

                    if (aiResponse) {
                        await msg.reply(aiResponse);
                        console.log(`🤖 Replied with AI response`);
                    } else {
                        await msg.reply('Maaf, saya tidak memahami pesan Anda. Silakan coba lagi.');
                    }
                } catch (aiError) {
                    console.error('AI Error:', aiError.message);
                    await msg.reply('Maaf, terjadi kesalahan dalam memproses pesan.');
                }
            }
        } catch (error) {
            console.error('Message handler error:', error.message);
        }
    };

    client.on('message', (msg) => handleIncomingMessage(msg, 'message'));

    return client;
}

// --- API Routes ---

app.get('/api/bot/status', (req, res) => {
    res.json({ isReady, isCleaning, isInitializing, hasQRCode: !!qrCodeData });
});

app.post('/api/bot/start', async (req, res) => {
    try {
        const result = await startBot();
        return res.json(result);
    } catch (error) {
        res.status(500).json({ message: 'Error memulai bot.', success: false });
    }
});

app.post('/api/bot/stop', async (req, res) => {
    try {
        if (!client) return res.json({ message: 'Bot tidak berjalan', success: false });
        isCleaning = true;
        isReady = false;
        qrCodeData = null;
        const clientToDestroy = client;
        client = null;
        res.json({ message: 'Bot dihentikan', success: true });
        setImmediate(async () => {
            try { await clientToDestroy.destroy(); } 
            catch (e) { console.error(e); } 
            finally { isCleaning = false; }
        });
    } catch (error) {
        isCleaning = false;
        res.status(500).json({ message: error.message, success: false });
    }
});

app.get('/api/bot/qr', (req, res) => {
    res.json({ qr: qrCodeData });
});

app.get('/api/datasets', (req, res) => {
    res.json({
        datasets: datasetManager.listDatasets(),
        totalDocuments: datasetManager.getAllDocuments().length
    });
});

app.get('/api/datasets/:name', (req, res) => {
    const docs = datasetManager.getDatasetDocuments(req.params.name);
    if (docs.length === 0) return res.status(404).json({ message: 'Not found' });
    res.json({ documents: docs });
});

app.post('/api/datasets', (req, res) => {
    try {
        const { name, data } = req.body;
        if (!name || !data) return res.status(400).json({ message: 'Missing fields' });
        res.json(datasetManager.saveDataset(name, data));
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.get('/api/knowledge/keywords', (req, res) => {
    res.json(loadKnowledge());
});

app.post('/api/knowledge/keyword', (req, res) => {
    try {
        const { keyword, response } = req.body;
        if (!keyword || !response) return res.status(400).json({ message: 'Missing fields', success: false });
        const knowledge = loadKnowledge();
        knowledge.responses[keyword.toLowerCase().trim()] = response;
        if (saveKnowledge(knowledge)) {
            res.json({ message: 'Keyword disimpan', success: true });
        } else {
            res.status(500).json({ message: 'Error save', success: false });
        }
    } catch (error) {
        res.status(500).json({ message: error.message, success: false });
    }
});

app.delete('/api/knowledge/keyword/:keyword', (req, res) => {
    try {
        const keyword = decodeURIComponent(req.params.keyword).toLowerCase();
        const knowledge = loadKnowledge();
        if (knowledge.responses[keyword]) {
            delete knowledge.responses[keyword];
            saveKnowledge(knowledge);
            res.json({ message: 'Dihapus', success: true });
        } else {
            res.status(404).json({ message: 'Not found', success: false });
        }
    } catch (error) {
        res.status(500).json({ message: error.message, success: false });
    }
});

app.get('/api/behavior', (req, res) => {
    const behavior = loadBehavior();
    behavior ? res.json(behavior) : res.status(404).json({ message: 'Not found' });
});

app.post('/api/behavior', (req, res) => {
    try {
        const obj = req.body;
        if (!obj || typeof obj !== 'object') return res.status(400).json({ message: 'Invalid' });
        saveBehavior(obj) ? res.json({ message: 'Saved', success: true }) : res.status(500).json({ success: false });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Server berjalan di http://localhost:${PORT}`);
    if (process.env.AUTO_START_BOT !== 'false') {
        setTimeout(() => {
            startBot().catch(err => console.error('Auto-start failed:', err.message));
        }, 500);
    }
});