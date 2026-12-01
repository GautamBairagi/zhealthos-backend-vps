require('dotenv').config()
const { GoogleGenAI } = require('@google/genai')

async function testAI() {
  const apiKey = process.env.GEMINI_API_KEY
  console.log('API Key set:', Boolean(apiKey), 'Length:', apiKey ? apiKey.length : 0)
  if (!apiKey) {
    console.log('No API key found in backend .env')
    return
  }

  try {
    const ai = new GoogleGenAI({ apiKey })
    const chat = ai.chats.create({
      model: 'gemini-2.5-flash',
      config: {
        systemInstruction: 'You are a clinical AI assistant.',
        temperature: 0.2
      }
    })
    const response = await chat.sendMessage({ message: 'Respond with "CLINICAL_AI_READY"' })
    console.log('AI Response:', response.text)
  } catch (err) {
    console.error('Gemini error:', err)
  }
}

testAI()
