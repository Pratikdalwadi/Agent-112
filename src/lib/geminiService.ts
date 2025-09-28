import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({ 
  apiKey: import.meta.env.VITE_GEMINI_API_KEY || ''
});

export interface GeminiTextExtractionResult {
  text: string;
  structuredData: {
    title?: string;
    headings: string[];
    paragraphs: string[];
    tables: string[];
    lists: string[];
  };
  confidence: number;
}

export async function extractTextWithGemini(imageDataUrl: string): Promise<GeminiTextExtractionResult> {
  try {
    // Convert data URL to base64
    const base64Data = imageDataUrl.split(',')[1];
    
    const prompt = `
Analyze this PDF page image and extract ALL text content with high precision. Please:

1. Extract every piece of visible text, maintaining the original structure and formatting
2. Identify different types of content (titles, headings, paragraphs, tables, lists)
3. Preserve spatial relationships and reading order
4. Return the results in a structured JSON format

Return a JSON object with this structure:
{
  "text": "complete extracted text with line breaks preserved",
  "structuredData": {
    "title": "main title if present",
    "headings": ["array of headings"],
    "paragraphs": ["array of paragraph texts"],
    "tables": ["array of table content"],
    "lists": ["array of list items"]
  },
  "confidence": 0.95
}

Focus on accuracy and completeness. Extract even small text elements like footnotes, captions, and page numbers.
`;

    const imageParts = [
      {
        inlineData: {
          data: base64Data,
          mimeType: 'image/png'
        }
      }
    ];

    const response = await ai.models.generateContent({
      model: 'gemini-2.0-flash',
      contents: [prompt, ...imageParts],
    });
    
    const text = response.text || '';
    
    // Try to parse as JSON, fallback to plain text
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        return {
          text: parsed.text || text,
          structuredData: parsed.structuredData || {
            headings: [],
            paragraphs: [text],
            tables: [],
            lists: []
          },
          confidence: parsed.confidence || 0.9
        };
      }
    } catch (parseError) {
      console.warn('Could not parse Gemini response as JSON, using raw text');
    }
    
    // Fallback to raw text
    return {
      text: text,
      structuredData: {
        headings: [],
        paragraphs: [text],
        tables: [],
        lists: []
      },
      confidence: 0.8
    };
    
  } catch (error) {
    console.error('Gemini API error:', error);
    throw new Error(`Gemini text extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export async function analyzeDocumentStructure(imageDataUrl: string): Promise<{
  layout: string;
  elements: Array<{
    type: string;
    content: string;
    confidence: number;
  }>;
}> {
  try {
    const base64Data = imageDataUrl.split(',')[1];
    
    const prompt = `
Analyze this document page and identify its structural elements and layout. Return a JSON object describing:

1. Overall layout type (single-column, multi-column, mixed, etc.)
2. Individual elements with their types and content

Return JSON in this format:
{
  "layout": "layout description",
  "elements": [
    {
      "type": "header|paragraph|title|table|list|footer|image",
      "content": "text content",
      "confidence": 0.95
    }
  ]
}
`;

    const imageParts = [
      {
        inlineData: {
          data: base64Data,
          mimeType: 'image/png'
        }
      }
    ];

    const response = await ai.models.generateContent({
      model: 'gemini-2.0-flash',
      contents: [prompt, ...imageParts],
    });
    
    const text = response.text || '';
    
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0]);
      }
    } catch (parseError) {
      console.warn('Could not parse structure analysis response');
    }
    
    return {
      layout: 'single-column',
      elements: [{
        type: 'paragraph',
        content: text,
        confidence: 0.7
      }]
    };
    
  } catch (error) {
    console.error('Document structure analysis error:', error);
    throw new Error(`Document analysis failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}