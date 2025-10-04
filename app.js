// EventBus - Central event system for all components
const EventBus = {
    events: {},
    on(event, handler) {
        if (!this.events[event]) this.events[event] = [];
        this.events[event].push(handler);
    },
    emit(event, data) {
        if (!this.events[event]) return;
        this.events[event].forEach(handler => handler(data));
    },
    off(event, handler) {
        if (!this.events[event]) return;
        this.events[event] = this.events[event].filter(h => h !== handler);
    }
};

// APIKeyManager - Handles API key storage with security options
class APIKeyManager {
    constructor() {
        this.apiKey = '';
        this.baseURL = 'https://api.openai.com/v1';
        this.loadKey();
    }

    loadKey() {
        // Check localStorage first (if user opted to remember)
        this.apiKey = localStorage.getItem('openai_api_key') || '';
        if (!this.apiKey) {
            // Fall back to sessionStorage
            this.apiKey = sessionStorage.getItem('openai_api_key') || '';
        }
    }

    setKey(key, remember = false) {
        // Clean the API key - remove any whitespace or special characters
        const cleanKey = key.trim();
        
        // Validate API key format
        if (!cleanKey.startsWith('sk-') || cleanKey.length < 40) {
            console.error('Invalid API key format');
            EventBus.emit('error', 'Invalid API key format. It should start with "sk-" and be at least 40 characters.');
            return false;
        }
        
        this.apiKey = cleanKey;
        sessionStorage.setItem('openai_api_key', cleanKey);
        
        if (remember) {
            localStorage.setItem('openai_api_key', cleanKey);
        } else {
            localStorage.removeItem('openai_api_key');
        }
        
        EventBus.emit('api-key-set', { key: cleanKey, remember });
        return true;
    }

    getKey() {
        return this.apiKey;
    }

    clearKey() {
        this.apiKey = '';
        sessionStorage.removeItem('openai_api_key');
        localStorage.removeItem('openai_api_key');
    }

    async makeRequest(endpoint, data, abortController = null) {
        if (!this.apiKey) {
            throw new Error('API key not set');
        }
        
        // Ensure clean API key
        const cleanKey = this.apiKey.trim();
        
        const options = {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${cleanKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(data)
        };

        if (abortController) {
            options.signal = abortController.signal;
        }

        let retries = 0;
        const maxRetries = 3;
        
        while (retries <= maxRetries) {
            try {
                const response = await fetch(`${this.baseURL}${endpoint}`, options);
                
                if (response.ok) {
                    return await response.json();
                }

                // Don't retry on 4xx errors (client errors)
                if (response.status >= 400 && response.status < 500) {
                    const error = await response.text();
                    throw new Error(`API Error (${response.status}): ${error}`);
                }

                // Retry on 5xx errors (server errors)
                if (response.status >= 500 && retries < maxRetries) {
                    retries++;
                    await new Promise(resolve => setTimeout(resolve, Math.pow(2, retries) * 1000));
                    continue;
                }

                throw new Error(`API Error (${response.status})`);
                
            } catch (error) {
                if (error.name === 'AbortError') {
                    throw new Error('Request cancelled');
                }
                if (retries >= maxRetries || !error.message.includes('API Error (5')) {
                    throw error;
                }
                retries++;
                await new Promise(resolve => setTimeout(resolve, Math.pow(2, retries) * 1000));
            }
        }
    }
}

// ConfigManager - Manages user selections
class ConfigManager {
    constructor() {
        this.config = {
            duration: null,
            difficulty: null,
            topic: null,
            lowCostMode: false
        };
    }

    setDuration(duration) {
        this.config.duration = duration;
        EventBus.emit('duration-set', duration);
    }

    setDifficulty(difficulty) {
        this.config.difficulty = difficulty;
        EventBus.emit('difficulty-set', difficulty);
    }

    setTopic(topic) {
        this.config.topic = topic;
        EventBus.emit('topic-set', topic);
    }

    setLowCostMode(enabled) {
        this.config.lowCostMode = enabled;
        EventBus.emit('low-cost-mode', enabled);
    }

    getConfig() {
        return { ...this.config };
    }

    getDifficultyPrompt() {
        const prompts = {
            beginner: "Use only the 2000 most common English words. Max 10 words per sentence. Max 2 sentences.",
            intermediate: "Natural conversation, 1-3 sentences. Avoid uncommon idioms.",
            advanced: "Use idioms and phrasal verbs. 2-5 sentences."
        };
        return prompts[this.config.difficulty] || prompts.intermediate;
    }
}

// Timer - Drift-free timer implementation
class Timer {
    constructor(duration) {
        this.duration = duration * 60000; // Convert to milliseconds
        this.deadline = null;
        this.intervalId = null;
    }

    start() {
        this.deadline = performance.now() + this.duration;
        this.intervalId = setInterval(() => {
            const remaining = this.getRemainingTime();
            EventBus.emit('timer-tick', remaining);
            
            if (remaining <= 0) {
                this.stop();
                EventBus.emit('timer-expired');
            }
        }, 1000);
    }

    stop() {
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
        }
    }

    getRemainingTime() {
        if (!this.deadline) return this.duration;
        return Math.max(0, this.deadline - performance.now());
    }

    getElapsedTime() {
        if (!this.deadline) return 0;
        return this.duration - this.getRemainingTime();
    }
}

// SessionManager - Manages conversation state and messages
class SessionManager {
    constructor() {
        this.state = 'idle'; // idle, configuring, active, complete
        this.messages = [];
        this.timer = null;
        this.abortController = null;
        this.totalCost = 0;
        this.messageCount = 0;
    }

    setState(newState) {
        this.state = newState;
        EventBus.emit('state-change', newState);
    }

    startSession(config) {
        this.messages = [];
        this.totalCost = 0;
        this.messageCount = 0;
        this.timer = new Timer(config.duration);
        this.timer.start();
        this.setState('active');
        
        // Add system message based on difficulty
        const systemPrompt = `You are a friendly English conversation partner helping someone practice English. 
        Topic: ${config.topic}
        ${app.config.getDifficultyPrompt()}
        Keep the conversation natural and engaging. Ask follow-up questions.
        IMPORTANT: Keep your responses conversational and focused on the topic. 
        Don't just acknowledge - always add a follow-up question or share something related to keep the conversation flowing.
        Act like a friend having a real conversation, not a teacher.`;
        
        this.messages.push({ role: 'system', content: systemPrompt });
    }

    addMessage(role, content) {
        this.messages.push({ role, content });
        this.messageCount++;
        
        // Trim context if needed (keep last 8-10 message pairs)
        if (this.messages.length > 21) {
            // Keep system message and last 20 messages (10 pairs)
            this.messages = [this.messages[0], ...this.messages.slice(-20)];
        }
        
        // Estimate cost (rough approximation)
        const charCount = content.length;
        const estimatedTokens = charCount / 4;
        const costPerToken = app.config.getConfig().lowCostMode ? 0.00001 : 0.00002;
        this.totalCost += estimatedTokens * costPerToken;
        
        EventBus.emit('message-added', { role, content, cost: this.totalCost });
    }

    async sendMessage(content) {
        if (this.state !== 'active') return;
        
        this.addMessage('user', content);
        this.setState('processing');
        
        this.abortController = new AbortController();
        
        try {
            const config = app.config.getConfig();
            const response = await app.apiKey.makeRequest('/chat/completions', {
                model: 'gpt-4o-mini',
                messages: this.messages,
                temperature: config.lowCostMode ? 0.5 : 0.7,
                max_tokens: config.lowCostMode ? 100 : 150
            }, this.abortController);
            
            const aiResponse = response.choices[0].message.content;
            this.addMessage('assistant', aiResponse);
            
            this.setState('active');
            return aiResponse;
            
        } catch (error) {
            this.setState('active');
            EventBus.emit('error', error.message);
            throw error;
        } finally {
            this.abortController = null;
        }
    }

    cancelRequest() {
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
            this.setState('active');
        }
    }

    endSession() {
        if (this.timer) {
            this.timer.stop();
        }
        this.setState('complete');
        
        const summary = {
            duration: this.timer ? this.timer.getElapsedTime() : 0,
            messages: this.messageCount,
            cost: this.totalCost,
            transcript: this.messages.filter(m => m.role !== 'system')
        };
        
        EventBus.emit('session-complete', summary);
        return summary;
    }

    getContextCharCount() {
        return this.messages.reduce((sum, msg) => sum + msg.content.length, 0);
    }
}

// AudioManager - Handles TTS and STT
class AudioManager {
    constructor() {
        this.queue = [];
        this.isPlaying = false;
        this.recognition = null;
        this.speakerEnabled = true;
        this.isListening = false;
        this.silenceTimer = null;
        this.lastSpeechTime = 0;
        this.currentTranscript = '';
        this.capabilities = this.detectCapabilities();
        this.initSTT();
    }

    detectCapabilities() {
        const caps = {
            chat: true,
            tts: true, // We'll use OpenAI TTS
            stt: false
        };

        // Check for Web Speech API
        if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
            caps.stt = true;
            // Mark as unreliable on Edge
            if (navigator.userAgent.includes('Edge')) {
                caps.stt = 'unreliable';
            }
        }

        EventBus.emit('capabilities-detected', caps);
        return caps;
    }

    initSTT() {
        if (this.capabilities.stt === true) {
            const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
            this.recognition = new SpeechRecognition();
            this.recognition.continuous = true;  // Keep listening continuously
            this.recognition.interimResults = true;  // Get interim results for better UX
            this.recognition.lang = 'en-US';
            this.recognition.maxAlternatives = 1;

            this.recognition.onresult = (event) => {
                // Build the current transcript from all results
                let interimTranscript = '';
                let finalTranscript = '';
                
                for (let i = event.resultIndex; i < event.results.length; i++) {
                    const result = event.results[i];
                    if (result.isFinal) {
                        finalTranscript += result[0].transcript + ' ';
                    } else {
                        interimTranscript += result[0].transcript;
                    }
                }
                
                // If we have a final transcript, process it
                if (finalTranscript.trim()) {
                    this.currentTranscript += finalTranscript;
                    this.lastSpeechTime = Date.now();
                    
                    // Clear any existing silence timer
                    if (this.silenceTimer) {
                        clearTimeout(this.silenceTimer);
                    }
                    
                    // Set a timer to detect end of speech (1.5 seconds of silence)
                    this.silenceTimer = setTimeout(() => {
                        if (this.currentTranscript.trim()) {
                            console.log('Complete utterance:', this.currentTranscript);
                            EventBus.emit('speech-complete', this.currentTranscript.trim());
                            this.currentTranscript = '';
                        }
                    }, 1500);
                }
                
                // Show interim results for feedback
                if (interimTranscript) {
                    EventBus.emit('speech-interim', interimTranscript);
                }
            };

            this.recognition.onerror = (event) => {
                // Ignore no-speech and aborted errors (normal in continuous mode)
                if (event.error === 'no-speech' || event.error === 'aborted') {
                    return;
                }
                console.error('Speech recognition error:', event.error);
                EventBus.emit('stt-error', event.error);
            };
            
            this.recognition.onend = () => {
                console.log('Speech recognition ended, restarting...');
                this.isListening = false;
                
                // Always restart if mic is on and session is active
                const micToggle = document.getElementById('mic-toggle');
                if (micToggle && !micToggle.classList.contains('muted') && app.session && app.session.state === 'active') {
                    // Immediate restart for continuous listening
                    this.startContinuousListening();
                }
            };
            
            this.recognition.onspeechstart = () => {
                console.log('Speech detected');
                EventBus.emit('speech-start');
            };
            
            this.recognition.onspeechend = () => {
                console.log('Speech ended');
                EventBus.emit('speech-end');
            };
        }
    }

    async speak(text) {
        if (!this.speakerEnabled) return;
        
        // Show speaking indicator
        const speakingIndicator = document.getElementById('ai-speaking');
        if (speakingIndicator) {
            speakingIndicator.style.display = 'flex';
        }
        
        // Split into chunks for faster start
        const chunks = this.splitIntoChunks(text, 350);
        
        try {
            for (const chunk of chunks) {
                await this.playTTSChunk(chunk);
            }
        } finally {
            // Hide speaking indicator
            if (speakingIndicator) {
                speakingIndicator.style.display = 'none';
            }
        }
    }

    splitIntoChunks(text, maxLength) {
        const chunks = [];
        const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
        let currentChunk = '';

        for (const sentence of sentences) {
            if (currentChunk.length + sentence.length <= maxLength) {
                currentChunk += sentence;
            } else {
                if (currentChunk) chunks.push(currentChunk.trim());
                currentChunk = sentence;
            }
        }
        
        if (currentChunk) chunks.push(currentChunk.trim());
        return chunks;
    }

    async playTTSChunk(text) {
        try {
            EventBus.emit('tts-start', text);
            
            // Make direct fetch call for TTS with clean API key
            const apiKey = app.apiKey.getKey().trim();
            
            if (!apiKey || !apiKey.startsWith('sk-')) {
                throw new Error('Invalid API key');
            }
            
            const response = await fetch('https://api.openai.com/v1/audio/speech', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    model: 'tts-1',
                    input: text.substring(0, 500), // Limit to 500 chars
                    voice: 'alloy',
                    speed: 1.0
                })
            });

            if (!response.ok) {
                throw new Error(`TTS Error: ${response.status}`);
            }

            // Get audio blob and play
            const blob = await response.blob();
            const audio = new Audio();
            audio.src = URL.createObjectURL(blob);
            
            return new Promise((resolve, reject) => {
                audio.onended = () => {
                    URL.revokeObjectURL(audio.src);
                    EventBus.emit('tts-end');
                    resolve();
                };
                audio.onerror = (error) => {
                    console.error('Audio playback error:', error);
                    reject(error);
                };
                audio.play().catch(reject);
            });
            
        } catch (error) {
            console.error('TTS Error:', error);
            // Fallback to browser TTS
            return this.fallbackTTS(text);
        }
    }

    fallbackTTS(text) {
        if ('speechSynthesis' in window) {
            return new Promise((resolve) => {
                const utterance = new SpeechSynthesisUtterance(text);
                utterance.lang = 'en-US';
                utterance.onend = resolve;
                speechSynthesis.speak(utterance);
            });
        }
    }

    startContinuousListening() {
        if (!this.recognition || this.capabilities.stt !== true) {
            console.log('Speech recognition not available');
            return;
        }
        
        if (this.isListening) {
            console.log('Already listening');
            return;
        }
        
        try {
            this.recognition.start();
            this.isListening = true;
            console.log('Started continuous listening');
            EventBus.emit('listening-start');
        } catch (error) {
            if (error.message && error.message.includes('already started')) {
                console.log('Recognition already active');
                this.isListening = true;
            } else {
                console.error('Failed to start listening:', error);
                this.isListening = false;
                // Retry after a short delay
                setTimeout(() => this.startContinuousListening(), 1000);
            }
        }
    }

    stopListening() {
        if (this.recognition) {
            try {
                this.isListening = false;
                this.recognition.abort();  // Use abort for immediate stop
                console.log('Stopped listening');
                
                // Clear any pending timers and transcripts
                if (this.silenceTimer) {
                    clearTimeout(this.silenceTimer);
                    this.silenceTimer = null;
                }
                this.currentTranscript = '';
                
                EventBus.emit('listening-stop');
            } catch (error) {
                console.error('Failed to stop listening:', error);
            }
        }
    }
}

// UIController - Manages all UI interactions
class UIController {
    constructor() {
        this.currentView = null;
        this.isProcessingSpeech = false;
        this.speechHandler = null;
        this.setupEventListeners();
        this.bindEvents();
    }

    setupEventListeners() {
        // EventBus listeners
        EventBus.on('state-change', (state) => this.handleStateChange(state));
        EventBus.on('message-added', (data) => this.addMessageToUI(data));
        EventBus.on('timer-tick', (remaining) => this.updateTimer(remaining));
        EventBus.on('error', (message) => this.showError(message));
        EventBus.on('capabilities-detected', (caps) => this.showCapabilities(caps));
        EventBus.on('session-complete', (summary) => this.showSummary(summary));
    }

    bindEvents() {
        // We'll bind events after rendering views
    }

    render(viewName) {
        const app = document.getElementById('app');
        const template = document.getElementById(`view-${viewName}`);
        
        if (!template) return;
        
        const clone = template.content.cloneNode(true);
        app.innerHTML = '';
        app.appendChild(clone);
        
        this.currentView = viewName;
        this.bindViewEvents(viewName);
    }

    bindViewEvents(viewName) {
        switch(viewName) {
            case 'setup':
                this.bindSetupEvents();
                break;
            case 'convo':
                this.bindConvoEvents();
                break;
            case 'summary':
                this.bindSummaryEvents();
                break;
        }
    }

    bindSetupEvents() {
        const saveBtn = document.getElementById('save-api-key');
        const startBtn = document.getElementById('start-conversation');
        const showHideBtn = document.getElementById('show-hide-key');
        
        // Show/Hide API key button
        if (showHideBtn) {
            showHideBtn.addEventListener('click', () => {
                const keyInput = document.getElementById('api-key');
                if (keyInput.type === 'password') {
                    keyInput.type = 'text';
                    showHideBtn.textContent = 'Hide Key';
                } else {
                    keyInput.type = 'password';
                    showHideBtn.textContent = 'Show Key';
                }
            });
        }
        
        // Save API key
        if (saveBtn) {
            saveBtn.addEventListener('click', async () => {
                const keyInput = document.getElementById('api-key');
                const key = keyInput.value.trim();
                const remember = document.getElementById('remember').checked;
                
                if (!key) {
                    this.showError('Please enter an API key');
                    return;
                }
                
                // Clean the key and validate
                const success = app.apiKey.setKey(key, remember);
                if (!success) {
                    keyInput.focus();
                    return;
                }
                
                // Test the API key
                try {
                    saveBtn.textContent = 'Validating...';
                    saveBtn.disabled = true;
                    
                    const response = await fetch('https://api.openai.com/v1/models', {
                        headers: {
                            'Authorization': `Bearer ${app.apiKey.getKey()}`
                        }
                    });
                    
                    if (!response.ok) {
                        throw new Error('Invalid API key');
                    }
                    
                    console.log('API key validated successfully');
                    const durationOptions = document.getElementById('duration-options');
                    if (durationOptions) {
                        durationOptions.style.display = 'block';
                        saveBtn.style.display = 'none';
                    }
                } catch (error) {
                    console.error('API key validation failed:', error);
                    this.showError('Invalid API key. Please check and try again.');
                    saveBtn.textContent = 'Continue';
                    saveBtn.disabled = false;
                    keyInput.focus();
                }
            });
        }

        // Duration buttons
        document.querySelectorAll('.duration-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                // Get the button that was clicked (could be child element)
                const clickedBtn = e.target.closest('.duration-btn');
                if (!clickedBtn) return;
                
                document.querySelectorAll('.duration-btn').forEach(b => b.classList.remove('selected'));
                clickedBtn.classList.add('selected');
                
                const duration = parseInt(clickedBtn.dataset.duration);
                console.log('Duration selected:', duration);
                app.config.setDuration(duration);
                
                const difficultyOptions = document.getElementById('difficulty-options');
                if (difficultyOptions) {
                    difficultyOptions.style.display = 'block';
                }
            });
        });

        // Difficulty buttons
        document.querySelectorAll('.difficulty-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                // Get the button that was clicked (could be child element)
                const clickedBtn = e.target.closest('.difficulty-btn');
                if (!clickedBtn) return;
                
                document.querySelectorAll('.difficulty-btn').forEach(b => b.classList.remove('selected'));
                clickedBtn.classList.add('selected');
                
                const difficulty = clickedBtn.dataset.difficulty;
                console.log('Difficulty selected:', difficulty);
                app.config.setDifficulty(difficulty);
                
                const topicOptions = document.getElementById('topic-options');
                if (topicOptions) {
                    topicOptions.style.display = 'block';
                }
            });
        });

        // Topic buttons
        document.querySelectorAll('.topic-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                // Get the button that was clicked (could be child element)
                const clickedBtn = e.target.closest('.topic-btn');
                if (!clickedBtn) return;
                
                document.querySelectorAll('.topic-btn').forEach(b => b.classList.remove('selected'));
                clickedBtn.classList.add('selected');
                
                const topic = clickedBtn.dataset.topic === 'random' 
                    ? this.getRandomTopic() 
                    : clickedBtn.dataset.topic;
                
                console.log('Topic selected:', topic);
                app.config.setTopic(topic);
                
                const startBtn = document.getElementById('start-conversation');
                if (startBtn) {
                    startBtn.style.display = 'block';
                    console.log('Start button shown');
                }
            });
        });

        // Custom topic
        document.getElementById('use-custom-topic')?.addEventListener('click', () => {
            const customTopic = document.getElementById('custom-topic').value;
            if (customTopic) {
                app.config.setTopic(customTopic);
                document.getElementById('start-conversation').style.display = 'block';
            }
        });

        // Start conversation
        startBtn?.addEventListener('click', async () => {
            const config = app.config.getConfig();
            if (config.duration && config.difficulty && config.topic) {
                console.log('Starting session with config:', config);
                app.session.startSession(config);
                this.render('convo');
                await this.initializeConversation();
            } else {
                console.error('Missing config:', config);
                this.showError('Please complete all selections before starting');
            }
        });
    }

    bindConvoEvents() {
        const micToggle = document.getElementById('mic-toggle');
        const endCall = document.getElementById('end-call');
        const speakerToggle = document.getElementById('speaker-toggle');
        const transcriptToggle = document.getElementById('transcript-toggle');
        const lowCostCheckbox = document.getElementById('low-cost-mode');
        
        // Mic toggle for voice conversation
        micToggle?.addEventListener('click', () => {
            if (micToggle.classList.contains('muted')) {
                // Unmute mic - start continuous listening
                micToggle.classList.remove('muted');
                micToggle.querySelector('.btn-label').textContent = 'Mic On';
                micToggle.querySelector('.mic-icon').textContent = '🎤';
                
                if (app.audio.capabilities.stt === true) {
                    app.audio.startContinuousListening();
                }
            } else {
                // Mute mic - stop listening
                micToggle.classList.add('muted');
                micToggle.querySelector('.btn-label').textContent = 'Mic Off';
                micToggle.querySelector('.mic-icon').textContent = '🔇';
                app.audio.stopListening();
            }
        });

        // End call button
        endCall?.addEventListener('click', () => {
            if (confirm('Are you sure you want to end this call?')) {
                app.session.endSession();
            }
        });

        // Speaker toggle (for TTS)
        speakerToggle?.addEventListener('click', () => {
            if (speakerToggle.classList.contains('muted')) {
                speakerToggle.classList.remove('muted');
                speakerToggle.querySelector('.btn-label').textContent = 'Speaker On';
                speakerToggle.querySelector('.speaker-icon').textContent = '🔊';
                app.audio.speakerEnabled = true;
            } else {
                speakerToggle.classList.add('muted');
                speakerToggle.querySelector('.btn-label').textContent = 'Speaker Off';
                speakerToggle.querySelector('.speaker-icon').textContent = '🔈';
                app.audio.speakerEnabled = false;
            }
        });

        // Transcript toggle
        transcriptToggle?.addEventListener('click', () => {
            const content = document.querySelector('.transcript-content');
            if (content.style.display === 'none') {
                content.style.display = 'block';
                transcriptToggle.textContent = 'Hide';
            } else {
                content.style.display = 'none';
                transcriptToggle.textContent = 'Show';
            }
        });

        // Low-cost mode
        lowCostCheckbox?.addEventListener('change', (e) => {
            app.config.setLowCostMode(e.target.checked);
        });

        // Handle complete speech utterances
        const speechCompleteHandler = async (transcript) => {
            // Don't process if already processing or if AI is speaking
            if (this.isProcessingSpeech || app.audio.isPlaying) {
                console.log('Skipping - already processing or AI is speaking');
                return;
            }
            
            this.isProcessingSpeech = true;
            
            // Add user message to transcript
            this.addToTranscript('You', transcript);
            
            // Update status
            this.updateCallStatus('🤔', 'AI is thinking...');
            
            try {
                // Send to AI and get response
                const response = await app.session.sendMessage(transcript);
                
                // Speak the response (don't interrupt user)
                if (app.audio.speakerEnabled !== false) {
                    this.updateCallStatus('🗣️', 'AI is speaking...');
                    await app.audio.speak(response);
                }
                
                this.updateCallStatus('🎤', 'Listening...');
            } catch (error) {
                console.error('Conversation error:', error);
                this.updateCallStatus('❌', 'Error - please continue');
            } finally {
                this.isProcessingSpeech = false;
            }
        };
        
        // Handle interim speech (for visual feedback)
        const speechInterimHandler = (text) => {
            // Show user is speaking
            this.updateCallStatus('🗣️', 'You are speaking...');
        };
        
        // Remove old handlers and add new ones
        EventBus.off('speech-complete', this.speechCompleteHandler);
        EventBus.off('speech-interim', this.speechInterimHandler);
        this.speechCompleteHandler = speechCompleteHandler;
        this.speechInterimHandler = speechInterimHandler;
        EventBus.on('speech-complete', speechCompleteHandler);
        EventBus.on('speech-interim', speechInterimHandler);

        // STT error handling
        EventBus.on('stt-error', (error) => {
            console.error('Speech recognition error:', error);
            this.updateCallStatus('⚠️', 'Mic error - retrying...');
            
            // Restart continuous listening if mic is on
            const micToggle = document.getElementById('mic-toggle');
            if (micToggle && !micToggle.classList.contains('muted')) {
                setTimeout(() => app.audio.startContinuousListening(), 1000);
            }
        });
        
        // Visual feedback for speech events
        EventBus.on('speech-start', () => {
            const micToggle = document.getElementById('mic-toggle');
            if (micToggle) {
                micToggle.style.background = '#22c55e';  // Green when detecting speech
            }
        });
        
        EventBus.on('speech-end', () => {
            const micToggle = document.getElementById('mic-toggle');
            if (micToggle && !micToggle.classList.contains('muted')) {
                micToggle.style.background = '#10b981';  // Back to normal
            }
        });
    }

    bindSummaryEvents() {
        document.getElementById('copy-transcript')?.addEventListener('click', () => {
            const summary = app.session.messages.filter(m => m.role !== 'system')
                .map(m => `${m.role.toUpperCase()}: ${m.content}`)
                .join('\n\n');
            
            navigator.clipboard.writeText(summary);
            this.showError('Transcript copied to clipboard!');
        });

        document.getElementById('new-session')?.addEventListener('click', () => {
            this.render('setup');
        });
    }

    async initializeConversation() {
        // Send initial greeting with specific topic starter
        const config = app.config.getConfig();
        const topic = config.topic.replace('-', ' ');
        
        // Create engaging, specific opening questions based on topic
        const topicStarters = {
            'daily-life': "Good morning! Did you have breakfast today? I'm curious what you usually eat in the morning.",
            'daily life': "Good morning! Did you have breakfast today? I'm curious what you usually eat in the morning.",
            'work': "How was your work day today? Tell me, what kind of work do you do?",
            'travel': "Have you traveled anywhere interesting recently? Or is there a place you dream of visiting?",
            'social': "When was the last time you met up with friends? What did you do together?",
            'hobbies': "What do you like to do in your free time? I'd love to hear about your favorite hobby!",
            'education': "Are you studying anything new these days? What subjects interest you the most?",
            'technology': "What's your favorite app or gadget that you use every day? I'm curious how technology helps you!",
            'health': "Do you exercise regularly? What's your favorite way to stay healthy?",
            'culture': "Have you watched any good movies or TV shows lately? What kind of entertainment do you enjoy?",
            'shopping': "When did you last go shopping? Do you prefer shopping online or in stores?",
            'food': "What's your favorite food? Have you tried cooking anything new recently?",
            'weather': "How's the weather where you are today? Do you like this kind of weather?",
            'family': "Do you have a big family? Tell me about them!",
            'sports': "Do you follow any sports? Or do you play any sports yourself?",
            'music': "What kind of music do you listen to? Who's your favorite artist?",
            'books': "Are you reading any books right now? What genres do you enjoy?",
            'pets': "Do you have any pets? I'd love to hear about them!",
            'weekend': "What do you usually do on weekends? Do you have any plans for this weekend?",
            'cooking': "Do you enjoy cooking? What's the last meal you prepared?"
        };
        
        // Get specific starter or use a fallback
        const greeting = topicStarters[topic] || 
                        topicStarters[topic.toLowerCase()] || 
                        `Let's talk about ${topic}! ${topicStarters['daily-life']}`;
        
        console.log('Initializing conversation with topic:', topic);
        app.session.addMessage('assistant', greeting);
        
        // Update UI with session info
        if (document.getElementById('session-difficulty')) {
            document.getElementById('session-difficulty').textContent = config.difficulty;
        }
        if (document.getElementById('session-topic')) {
            document.getElementById('session-topic').textContent = topic;
        }
        
        // Update status
        this.updateCallStatus('🤖', 'AI is speaking...');
        
        // Speak the greeting
        try {
            await app.audio.speak(greeting);
        } catch (error) {
            console.error('Failed to speak greeting:', error);
            this.showError('TTS failed - check your API key');
        }
        
        // Update status
        this.updateCallStatus('🎤', 'Your turn to speak');
        
        // Request microphone permission ONCE and start continuous listening
        if (app.audio.capabilities.stt === true) {
            const micToggle = document.getElementById('mic-toggle');
            if (micToggle && !micToggle.classList.contains('muted')) {
                // Start continuous listening - permission requested only once
                setTimeout(() => {
                    app.audio.startContinuousListening();
                    this.updateCallStatus('🎤', 'Listening... Just speak naturally!');
                }, 1000);
            }
        } else {
            this.showError('Microphone not available - please check browser permissions');
        }
    }

    handleStateChange(state) {
        const messages = {
            idle: 'Ready to start',
            configuring: 'Setting up call...',
            active: 'Call active',
            processing: 'AI is thinking...',
            complete: 'Call ended'
        };
        
        const icons = {
            idle: '⏸️',
            configuring: '⚙️',
            active: '🎤',
            processing: '🤔',
            complete: '📴'
        };
        
        this.updateCallStatus(icons[state] || '🎤', messages[state] || state);
        
        // Show/hide speaking indicator
        const speakingIndicator = document.getElementById('ai-speaking');
        if (speakingIndicator) {
            speakingIndicator.style.display = state === 'processing' ? 'flex' : 'none';
        }
    }

    addMessageToUI(data) {
        // Only add AI messages to transcript (user messages are added in speech handler)
        if (data.role === 'assistant') {
            this.addToTranscript('AI', data.content);
        }
        
        // Update cost display
        const costDisplay = document.getElementById('cost-amount');
        if (costDisplay) {
            costDisplay.textContent = `$${data.cost.toFixed(4)}`;
        }
    }

    addToTranscript(speaker, text) {
        const transcript = document.getElementById('transcript');
        if (!transcript) return;
        
        const entry = document.createElement('div');
        entry.className = 'transcript-entry';
        
        const speakerEl = document.createElement('div');
        speakerEl.className = `transcript-speaker ${speaker === 'AI' ? 'ai' : ''}`;
        speakerEl.textContent = speaker + ':';
        
        const textEl = document.createElement('div');
        textEl.className = 'transcript-text';
        textEl.textContent = text;
        
        entry.appendChild(speakerEl);
        entry.appendChild(textEl);
        transcript.appendChild(entry);
        
        // Scroll to bottom
        transcript.scrollTop = transcript.scrollHeight;
    }

    updateCallStatus(icon, text) {
        const statusIcon = document.querySelector('#call-status .status-icon');
        const statusText = document.querySelector('#call-status .status-text');
        
        if (statusIcon) statusIcon.textContent = icon;
        if (statusText) statusText.textContent = text;
    }

    updateTimer(remaining) {
        const timerEl = document.getElementById('session-timer');
        if (timerEl) {
            const minutes = Math.floor(remaining / 60000);
            const seconds = Math.floor((remaining % 60000) / 1000);
            timerEl.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        }
    }

    showError(message) {
        const banner = document.getElementById('error-banner');
        const messageEl = document.getElementById('error-message');
        
        if (banner && messageEl) {
            messageEl.textContent = message;
            banner.style.display = 'flex';
            
            setTimeout(() => {
                banner.style.display = 'none';
            }, 5000);
        }
    }

    showCapabilities(caps) {
        const modal = document.getElementById('capabilities-modal');
        if (modal && !sessionStorage.getItem('capabilities-shown')) {
            document.getElementById('cap-chat').textContent = '✅ Ready';
            document.getElementById('cap-tts').textContent = '✅ Ready';
            document.getElementById('cap-stt').textContent = caps.stt === true ? '✅ Ready' : 
                                                          caps.stt === 'unreliable' ? '⚠️ Limited' : 
                                                          '❌ Not available';
            
            modal.style.display = 'flex';
            sessionStorage.setItem('capabilities-shown', 'true');
            
            const closeBtn = document.getElementById('close-capabilities');
            if (closeBtn) {
                closeBtn.onclick = () => {
                    modal.style.display = 'none';
                };
            }
        }
    }

    showSummary(summary) {
        this.render('summary');
        
        // Format duration
        const duration = summary.duration;
        const minutes = Math.floor(duration / 60000);
        const seconds = Math.floor((duration % 60000) / 1000);
        
        document.getElementById('summary-duration').textContent = 
            `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        document.getElementById('summary-messages').textContent = summary.messages;
        document.getElementById('summary-cost').textContent = `$${summary.cost.toFixed(4)}`;
        
        // Simple evaluation
        const evaluation = `
            <p>Great job completing your ${minutes} minute conversation practice!</p>
            <p>You exchanged ${summary.messages} messages and practiced discussing ${app.config.getConfig().topic}.</p>
            <p>Keep practicing regularly to improve your English fluency!</p>
        `;
        document.getElementById('evaluation-content').innerHTML = evaluation;
    }

    getRandomTopic() {
        const topics = ['daily-life', 'work', 'travel', 'social', 'hobbies', 
                       'education', 'technology', 'health', 'culture', 'shopping',
                       'food', 'weather', 'family', 'sports', 'music', 'books',
                       'pets', 'weekend', 'cooking'];
        return topics[Math.floor(Math.random() * topics.length)];
    }
}

// Initialize application
const app = {
    eventBus: EventBus,
    apiKey: new APIKeyManager(),
    config: new ConfigManager(),
    session: new SessionManager(),
    audio: new AudioManager(),
    ui: new UIController()
};

// Start the app
document.addEventListener('DOMContentLoaded', () => {
    console.log('App initialized');
    
    // Render setup view
    app.ui.render('setup');
    
    // Check for existing API key
    if (app.apiKey.getKey()) {
        const apiKeyInput = document.getElementById('api-key');
        if (apiKeyInput) {
            // Show the key (masked)
            const key = app.apiKey.getKey();
            if (key && key.startsWith('sk-') && key.length > 10) {
                apiKeyInput.value = key;
                // Don't auto-click to allow user to verify
                console.log('Found existing API key');
            } else {
                // Clear invalid stored key
                app.apiKey.clearKey();
                console.log('Cleared invalid stored key');
            }
        }
    }
    
    // Error banner dismiss - bind globally
    document.addEventListener('click', (e) => {
        if (e.target && e.target.id === 'error-dismiss') {
            const banner = document.getElementById('error-banner');
            if (banner) banner.style.display = 'none';
        }
    });
    
    // Timer expiration handler
    EventBus.on('timer-expired', () => {
        app.session.endSession();
    });
    
    // TTS events
    EventBus.on('tts-start', () => {
        const indicator = document.getElementById('ai-speaking');
        if (indicator) indicator.style.display = 'flex';
    });
    
    EventBus.on('tts-end', () => {
        const indicator = document.getElementById('ai-speaking');
        if (indicator) indicator.style.display = 'none';
    });
});