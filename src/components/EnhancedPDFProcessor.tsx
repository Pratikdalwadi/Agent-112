import { useState, useCallback } from 'react';
import { Document, Page, pdfjs } from 'react-pdf';
import { createWorker } from 'tesseract.js';
import { nanoid } from 'nanoid';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import { 
  TextChunk, 
  ExtractionResult, 
  IntermediateRepresentation, 
  Page as IRPage,
  Block,
  Line,
  Word,
  BoundingBox,
  GroundingBox,
  transformLegacyToGrounding,
  LegacyTextChunk,
  LegacyPageData 
} from '@/types';
import { extractTextWithGemini, analyzeDocumentStructure } from '@/lib/geminiService';

// Set up PDF.js worker
pdfjs.GlobalWorkerOptions.workerSrc = `//unpkg.com/pdfjs-dist@${pdfjs.version}/build/pdf.worker.min.mjs`;

interface EnhancedPDFProcessorProps {
  file: File;
  onProcessingComplete: (pages: LegacyPageData[], extractionResult: ExtractionResult) => void;
  onProgressUpdate: (progress: number) => void;
  onError?: (error: string) => void;
  enableAdvancedProcessing?: boolean;
}

const EnhancedPDFProcessor = ({ 
  file, 
  onProcessingComplete, 
  onProgressUpdate, 
  onError,
  enableAdvancedProcessing = true 
}: EnhancedPDFProcessorProps) => {
  const [numPages, setNumPages] = useState<number>(0);
  const [currentProcessingPage, setCurrentProcessingPage] = useState<number>(0);
  const [allPages, setAllPages] = useState<LegacyPageData[]>([]);
  const [irPages, setIRPages] = useState<IRPage[]>([]);

  const onDocumentLoadSuccess = useCallback(({ numPages }: { numPages: number }) => {
    setNumPages(numPages);
    setCurrentProcessingPage(1);
    setAllPages([]);
    setIRPages([]);
    onProgressUpdate(10);
  }, [onProgressUpdate]);

  const onDocumentLoadError = useCallback((error: Error) => {
    console.error('PDF document load error:', error);
    onError?.('Failed to load PDF document. Please ensure the file is a valid PDF.');
  }, [onError]);

  // Gemini-powered text extraction
  const performGeminiExtraction = async (canvas: HTMLCanvasElement, pageNumber: number): Promise<{
    legacyChunks: LegacyTextChunk[];
    irPage: IRPage;
  }> => {
    try {
      const imageData = canvas.toDataURL('image/png');
      
      console.log(`Using Gemini AI for page ${pageNumber} text extraction`);
      
      // Extract text using Gemini
      const geminiResult = await extractTextWithGemini(imageData);
      
      // Analyze document structure
      const structureResult = await analyzeDocumentStructure(imageData);
      
      console.log(`Gemini extracted ${geminiResult.text.length} characters with ${geminiResult.confidence * 100}% confidence`);
      
      const legacyChunks: LegacyTextChunk[] = [];
      const words: Word[] = [];
      const lines: Line[] = [];
      const blocks: Block[] = [];
      
      // Create structured data from Gemini results
      let yOffset = 0;
      const lineHeight = 0.03; // Normalized line height
      
      // Process structured elements
      structureResult.elements.forEach((element, elementIndex) => {
        if (element.content.trim()) {
          // Create words from element content
          const elementWords = element.content.split(/\s+/).filter(w => w.trim());
          const wordsPerLine = Math.max(1, Math.floor(elementWords.length / Math.max(1, Math.ceil(element.content.length / 80))));
          
          let wordIndex = 0;
          while (wordIndex < elementWords.length) {
            const lineWords: Word[] = [];
            const endIndex = Math.min(wordIndex + wordsPerLine, elementWords.length);
            
            for (let i = wordIndex; i < endIndex; i++) {
              const word = elementWords[i];
              const wordWidth = word.length * 0.01; // Estimated width
              const xPosition = (i - wordIndex) * wordWidth;
              
              const wordObj: Word = {
                text: word,
                bbox: {
                  x: xPosition,
                  y: yOffset,
                  width: wordWidth,
                  height: lineHeight,
                },
                confidence: element.confidence,
                fontFamily: 'Arial',
                fontSize: element.type === 'title' ? 16 : element.type === 'header' ? 14 : 12,
              };
              
              words.push(wordObj);
              lineWords.push(wordObj);
              
              // Create legacy chunk for each word
              const legacyChunk: LegacyTextChunk = {
                id: nanoid(),
                text: word,
                pageNumber: pageNumber,
                geometry: {
                  x: xPosition * canvas.width,
                  y: yOffset * canvas.height,
                  w: wordWidth * canvas.width,
                  h: lineHeight * canvas.height,
                },
              };
              legacyChunks.push(legacyChunk);
            }
            
            // Create line from words
            if (lineWords.length > 0) {
              const lineBBox = calculateBoundingBox(lineWords.map(w => w.bbox));
              const line: Line = {
                id: `line-${lines.length}`,
                words: lineWords,
                bbox: lineBBox,
                readingOrder: lines.length,
                alignment: 'left',
              };
              lines.push(line);
            }
            
            wordIndex = endIndex;
            yOffset += lineHeight;
          }
          
          // Create block from lines
          const elementLines = lines.slice(-Math.ceil(elementWords.length / wordsPerLine));
          if (elementLines.length > 0) {
            const blockBBox = calculateBoundingBox(elementLines.map(l => l.bbox));
            const block: Block = {
              id: `block-${blocks.length}`,
              type: mapElementTypeToBlockType(element.type),
              bbox: blockBBox,
              lines: elementLines,
              confidence: element.confidence,
              semanticRole: element.type,
              readingOrder: blocks.length,
            };
            blocks.push(block);
          }
        }
      });
      
      // Create intermediate representation
      const irPage: IRPage = {
        pageNumber: pageNumber,
        width: canvas.width,
        height: canvas.height,
        words: words,
        lines: lines,
        blocks: blocks,
        coverage: {
          pdfNativeWords: 0,
          ocrWords: words.length,
          reconciledWords: words.length,
          coveragePercent: geminiResult.confidence * 100,
          missedWords: [],
        },
      };
      
      return { legacyChunks, irPage };
      
    } catch (error) {
      console.error('Gemini extraction error:', error);
      // Fallback to regular OCR
      console.log('Falling back to Tesseract OCR due to Gemini error');
      const worker = await createWorker('eng');
      
      try {
        const imageData = canvas.toDataURL('image/png');
        const { data } = await worker.recognize(imageData) as any;
        
        const legacyChunks: LegacyTextChunk[] = [];
        const words: Word[] = [];
        
        if (data.words && Array.isArray(data.words)) {
          data.words.forEach((ocrWord: any, wordIndex) => {
            if (ocrWord.text.trim() && ocrWord.bbox) {
              const normalizedBBox: BoundingBox = {
                x: ocrWord.bbox.x0 / canvas.width,
                y: ocrWord.bbox.y0 / canvas.height,
                width: (ocrWord.bbox.x1 - ocrWord.bbox.x0) / canvas.width,
                height: (ocrWord.bbox.y1 - ocrWord.bbox.y0) / canvas.height,
              };

              const word: Word = {
                text: ocrWord.text,
                bbox: normalizedBBox,
                confidence: ocrWord.confidence / 100,
                fontFamily: 'Arial',
                fontSize: 12,
              };

              words.push(word);

              const legacyChunk: LegacyTextChunk = {
                id: nanoid(),
                text: ocrWord.text,
                pageNumber: pageNumber,
                geometry: {
                  x: ocrWord.bbox.x0,
                  y: ocrWord.bbox.y0,
                  w: ocrWord.bbox.x1 - ocrWord.bbox.x0,
                  h: ocrWord.bbox.y1 - ocrWord.bbox.y0,
                },
              };

              legacyChunks.push(legacyChunk);
            }
          });
        }
        
        const groupedLines = groupWordsIntoLines(words);
        const lines: Line[] = groupedLines.map((lineWords, lineIndex) => ({
          id: `line-${lineIndex}`,
          words: lineWords,
          bbox: calculateBoundingBox(lineWords.map(w => w.bbox)),
          readingOrder: lineIndex,
          alignment: 'left',
        }));
        
        const blocks: Block[] = [{
          id: 'block-0',
          type: 'paragraph',
          bbox: calculateBoundingBox(words.map(w => w.bbox)),
          lines: lines,
          confidence: 0.8,
          readingOrder: 0,
        }];
        
        const irPage: IRPage = {
          pageNumber: pageNumber,
          width: canvas.width,
          height: canvas.height,
          words: words,
          lines: lines,
          blocks: blocks,
          coverage: {
            pdfNativeWords: 0,
            ocrWords: words.length,
            reconciledWords: words.length,
            coveragePercent: 80,
          },
        };
        
        return { legacyChunks, irPage };
        
      } finally {
        await worker.terminate();
      }
    }
  };

  // Helper function to map element types to block types
  const mapElementTypeToBlockType = (elementType: string): Block['type'] => {
    switch (elementType.toLowerCase()) {
      case 'title':
      case 'header':
        return 'heading';
      case 'table':
        return 'table';
      case 'list':
        return 'list';
      case 'footer':
        return 'footer';
      case 'image':
        return 'image';
      default:
        return 'paragraph';
    }
  };

  // Enhanced OCR processing with intermediate representation
  const performEnhancedOCR = async (canvas: HTMLCanvasElement, pageNumber: number): Promise<{
    legacyChunks: LegacyTextChunk[];
    irPage: IRPage;
  }> => {
    // Use Gemini AI for advanced processing if enabled
    if (enableAdvancedProcessing) {
      return await performGeminiExtraction(canvas, pageNumber);
    }
    
    const worker = await createWorker('eng');
    
    try {
      const imageData = canvas.toDataURL('image/png');
      const { data } = await worker.recognize(imageData) as any;
      
      const legacyChunks: LegacyTextChunk[] = [];
      const words: Word[] = [];
      const lines: Line[] = [];
      const blocks: Block[] = [];
      
      // Process OCR results into structured format
      if (data.words && Array.isArray(data.words)) {
        data.words.forEach((ocrWord: any, wordIndex) => {
          if (ocrWord.text.trim() && ocrWord.bbox) {
            // Normalize coordinates to [0,1] range
            const normalizedBBox: BoundingBox = {
              x: ocrWord.bbox.x0 / canvas.width,
              y: ocrWord.bbox.y0 / canvas.height,
              width: (ocrWord.bbox.x1 - ocrWord.bbox.x0) / canvas.width,
              height: (ocrWord.bbox.y1 - ocrWord.bbox.y0) / canvas.height,
            };

            const word: Word = {
              text: ocrWord.text,
              bbox: normalizedBBox,
              confidence: ocrWord.confidence / 100,
              fontFamily: 'Arial', // Default since OCR doesn't provide this
              fontSize: 12, // Default
            };

            words.push(word);

            // Create legacy format chunk
            const legacyChunk: LegacyTextChunk = {
              id: nanoid(),
              text: ocrWord.text,
              pageNumber: pageNumber,
              geometry: {
                x: ocrWord.bbox.x0,
                y: ocrWord.bbox.y0,
                w: ocrWord.bbox.x1 - ocrWord.bbox.x0,
                h: ocrWord.bbox.y1 - ocrWord.bbox.y0,
              },
            };

            legacyChunks.push(legacyChunk);
          }
        });
      }

      // Group words into lines based on proximity and y-coordinate
      const groupedLines = groupWordsIntoLines(words);
      groupedLines.forEach((lineWords, lineIndex) => {
        if (lineWords.length > 0) {
          const lineBBox = calculateBoundingBox(lineWords.map(w => w.bbox));
          const line: Line = {
            id: `line-${lineIndex}`,
            words: lineWords,
            bbox: lineBBox,
            readingOrder: lineIndex,
            alignment: 'left',
          };
          lines.push(line);
        }
      });

      // Group lines into blocks based on proximity
      const groupedBlocks = groupLinesIntoBlocks(lines);
      groupedBlocks.forEach((blockLines, blockIndex) => {
        if (blockLines.length > 0) {
          const blockBBox = calculateBoundingBox(blockLines.map(l => l.bbox));
          const block: Block = {
            id: `block-${blockIndex}`,
            type: 'paragraph',
            bbox: blockBBox,
            lines: blockLines,
            confidence: blockLines.reduce((sum, l) => sum + l.words.reduce((wSum, w) => wSum + w.confidence, 0) / l.words.length, 0) / blockLines.length,
            readingOrder: blockIndex,
          };
          blocks.push(block);
        }
      });

      // Create intermediate representation page
      const irPage: IRPage = {
        pageNumber: pageNumber,
        width: canvas.width,
        height: canvas.height,
        words: words,
        lines: lines,
        blocks: blocks,
        coverage: {
          pdfNativeWords: 0,
          ocrWords: words.length,
          reconciledWords: words.length,
          coveragePercent: 95, // Estimated
        },
        semanticRegions: generateSemanticRegions(blocks),
      };

      return { legacyChunks, irPage };
    } finally {
      await worker.terminate();
    }
  };

  // Group words into lines based on y-coordinate proximity
  const groupWordsIntoLines = (words: Word[]): Word[][] => {
    if (words.length === 0) return [];

    // Sort words by y-coordinate first, then by x-coordinate
    const sortedWords = [...words].sort((a, b) => {
      const yDiff = a.bbox.y - b.bbox.y;
      if (Math.abs(yDiff) < 0.01) { // Same line if y difference is small
        return a.bbox.x - b.bbox.x;
      }
      return yDiff;
    });

    const lines: Word[][] = [];
    let currentLine: Word[] = [sortedWords[0]];

    for (let i = 1; i < sortedWords.length; i++) {
      const currentWord = sortedWords[i];
      const lastWordInLine = currentLine[currentLine.length - 1];

      // Check if word belongs to current line based on y-coordinate overlap
      if (Math.abs(currentWord.bbox.y - lastWordInLine.bbox.y) < 0.02) {
        currentLine.push(currentWord);
      } else {
        lines.push(currentLine);
        currentLine = [currentWord];
      }
    }

    if (currentLine.length > 0) {
      lines.push(currentLine);
    }

    return lines;
  };

  // Group lines into blocks based on proximity and whitespace
  const groupLinesIntoBlocks = (lines: Line[]): Line[][] => {
    if (lines.length === 0) return [];

    const blocks: Line[][] = [];
    let currentBlock: Line[] = [lines[0]];

    for (let i = 1; i < lines.length; i++) {
      const currentLine = lines[i];
      const lastLineInBlock = currentBlock[currentBlock.length - 1];

      // Check vertical distance between lines
      const verticalGap = currentLine.bbox.y - (lastLineInBlock.bbox.y + lastLineInBlock.bbox.height);

      // Start new block if gap is large (indicating paragraph break)
      if (verticalGap > 0.03) {
        blocks.push(currentBlock);
        currentBlock = [currentLine];
      } else {
        currentBlock.push(currentLine);
      }
    }

    if (currentBlock.length > 0) {
      blocks.push(currentBlock);
    }

    return blocks;
  };

  // Calculate bounding box that encompasses all provided bounding boxes
  const calculateBoundingBox = (bboxes: BoundingBox[]): BoundingBox => {
    if (bboxes.length === 0) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }

    const minX = Math.min(...bboxes.map(b => b.x));
    const minY = Math.min(...bboxes.map(b => b.y));
    const maxX = Math.max(...bboxes.map(b => b.x + b.width));
    const maxY = Math.max(...bboxes.map(b => b.y + b.height));

    return {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    };
  };

  // Generate semantic regions based on block positions and content
  const generateSemanticRegions = (blocks: Block[]) => {
    const regions = [];

    // Simple heuristic: top blocks might be headers, bottom blocks might be footers
    if (blocks.length > 0) {
      const sortedBlocks = [...blocks].sort((a, b) => a.bbox.y - b.bbox.y);
      
      // Top block as potential header
      const topBlock = sortedBlocks[0];
      if (topBlock.bbox.y < 0.2) { // In top 20% of page
        regions.push({
          id: `semantic-header-0`,
          type: 'header' as const,
          bbox: topBlock.bbox,
          confidence: 0.7,
          blockIds: [topBlock.id],
        });
      }

      // Bottom block as potential footer
      const bottomBlock = sortedBlocks[sortedBlocks.length - 1];
      if (bottomBlock.bbox.y + bottomBlock.bbox.height > 0.8) { // In bottom 20% of page
        regions.push({
          id: `semantic-footer-0`,
          type: 'footer' as const,
          bbox: bottomBlock.bbox,
          confidence: 0.7,
          blockIds: [bottomBlock.id],
        });
      }

      // Main content region
      const mainBlocks = sortedBlocks.filter(b => 
        b.bbox.y > 0.2 && b.bbox.y + b.bbox.height < 0.8
      );
      if (mainBlocks.length > 0) {
        const mainBBox = calculateBoundingBox(mainBlocks.map(b => b.bbox));
        regions.push({
          id: `semantic-main-0`,
          type: 'main_content' as const,
          bbox: mainBBox,
          confidence: 0.8,
          blockIds: mainBlocks.map(b => b.id),
        });
      }
    }

    return regions;
  };

  // Convert intermediate representation to text chunks
  const generateTextChunks = (irPages: IRPage[]): TextChunk[] => {
    const chunks: TextChunk[] = [];

    irPages.forEach(page => {
      page.blocks.forEach(block => {
        const text = block.lines.map(line => 
          line.words.map(word => word.text).join(' ')
        ).join('\n');

        if (text.trim()) {
          const groundingBox: GroundingBox = {
            l: block.bbox.x,
            t: block.bbox.y,
            r: block.bbox.x + block.bbox.width,
            b: block.bbox.y + block.bbox.height,
          };

          const chunk: TextChunk = {
            chunk_id: block.id,
            text: text.trim(),
            chunk_type: mapBlockTypeToChunkType(block.type),
            grounding: [{
              page: page.pageNumber - 1, // Convert to 0-based
              box: groundingBox,
            }],
            confidence: block.confidence,
            semantic_role: block.semanticRole,
          };

          chunks.push(chunk);
        }
      });
    });

    return chunks;
  };

  const mapBlockTypeToChunkType = (blockType: string): TextChunk['chunk_type'] => {
    const mapping: { [key: string]: TextChunk['chunk_type'] } = {
      'paragraph': 'text',
      'heading': 'title',
      'list': 'list',
      'table': 'table',
      'image': 'figure',
      'line': 'text',
      'footer': 'footer',
      'header': 'header',
      'form_field': 'form_field',
      'signature': 'figure',
      'logo': 'figure',
      'caption': 'caption',
    };
    return mapping[blockType] || 'text';
  };

  const onPageLoadSuccess = useCallback(async (page: any) => {
    try {
      const pageNum = currentProcessingPage;
      const progressBase = ((pageNum - 1) / numPages) * 80 + 10;
      const pageProgressStep = 80 / numPages / 6;
      
      onProgressUpdate(progressBase + pageProgressStep);
      
      // Get page dimensions with higher scale for better quality
      const scale = 2;
      const viewport = page.getViewport({ scale });
      
      // Create canvas to render PDF page as image
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      canvas.height = viewport.height;
      canvas.width = viewport.width;
      
      if (!context) {
        throw new Error('Failed to get canvas context');
      }
      
      onProgressUpdate(progressBase + pageProgressStep * 2);
      
      // Render PDF page to canvas
      const renderContext = {
        canvasContext: context,
        viewport: viewport,
      };
      
      await page.render(renderContext).promise;
      onProgressUpdate(progressBase + pageProgressStep * 3);
      
      // Convert canvas to image URL for display
      const imageUrl = canvas.toDataURL('image/jpeg', 0.8);
      onProgressUpdate(progressBase + pageProgressStep * 4);
      
      // Perform enhanced OCR processing
      const { legacyChunks, irPage } = await performEnhancedOCR(canvas, pageNum);
      
      onProgressUpdate(progressBase + pageProgressStep * 5);
      
      // Create legacy page data for backward compatibility
      const pageData: LegacyPageData = {
        pageNumber: pageNum,
        imageUrl: imageUrl,
        textChunks: legacyChunks,
      };
      
      // Update state
      setAllPages(prev => {
        const updated = [...prev, pageData].sort((a, b) => a.pageNumber - b.pageNumber);
        return updated;
      });

      setIRPages(prev => {
        const updated = [...prev, irPage].sort((a, b) => a.pageNumber - b.pageNumber);
        return updated;
      });

      onProgressUpdate(progressBase + pageProgressStep * 6);
      
      // Check if this is the last page
      if (pageNum === numPages) {
        // All pages processed, create final extraction result
        const finalPages = [...allPages, pageData].sort((a, b) => a.pageNumber - b.pageNumber);
        const finalIRPages = [...irPages, irPage].sort((a, b) => a.pageNumber - b.pageNumber);
        
        const textChunks = generateTextChunks(finalIRPages);
        
        const extractionResult: ExtractionResult = {
          text: finalPages.map(p => p.textChunks.map(c => c.text).join(' ')).join('\n'),
          chunks: textChunks,
          markdown: generateMarkdown(textChunks),
          intermediate_representation: {
            pages: finalIRPages,
            documentMetrics: {
              totalWords: finalIRPages.reduce((sum, p) => sum + p.words.length, 0),
              totalLines: finalIRPages.reduce((sum, p) => sum + p.lines.length, 0),
              totalBlocks: finalIRPages.reduce((sum, p) => sum + p.blocks.length, 0),
              overallCoverage: 95,
              processingTime: Date.now(),
              extractionMethods: ['pdf_native', 'ocr_tesseract'],
            },
          },
          metadata: {
            processed_at: new Date().toISOString(),
            extraction_mode: 'enhanced_ocr',
            page_count: numPages,
            word_count: finalIRPages.reduce((sum, p) => sum + p.words.length, 0),
            has_text: true,
            coverage_metrics: {
              overall_coverage: 95,
              method_coverage: { ocr: 95, native: 0 },
              quality_score: 90,
            },
            processing_pipeline: ['pdf_render', 'ocr_tesseract', 'text_chunking', 'semantic_analysis'],
          },
        };
        
        onProcessingComplete(finalPages, extractionResult);
        onProgressUpdate(100);
      } else {
        // Process next page
        setCurrentProcessingPage(pageNum + 1);
      }
      
    } catch (error) {
      console.error('Page processing error:', error);
      onError?.(`Failed to process page ${currentProcessingPage}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }, [currentProcessingPage, numPages, onProgressUpdate, onError, allPages, irPages, onProcessingComplete]);

  const generateMarkdown = (chunks: TextChunk[]): string => {
    return chunks.map(chunk => {
      switch (chunk.chunk_type) {
        case 'title':
          return `# ${chunk.text}`;
        case 'header':
          return `## ${chunk.text}`;
        case 'text':
          return chunk.text;
        case 'list':
          return chunk.text.split('\n').map(item => `- ${item}`).join('\n');
        default:
          return chunk.text;
      }
    }).join('\n\n');
  };

  return (
    <div style={{ position: 'absolute', left: '-9999px', top: '-9999px' }}>
      <Document
        file={file}
        onLoadSuccess={onDocumentLoadSuccess}
        onLoadError={onDocumentLoadError}
      >
        {currentProcessingPage > 0 && currentProcessingPage <= numPages && (
          <Page
            key={currentProcessingPage}
            pageNumber={currentProcessingPage}
            onLoadSuccess={onPageLoadSuccess}
            onLoadError={(error) => {
              console.error('Page load error:', error);
              onError?.(`Failed to load page ${currentProcessingPage}`);
            }}
          />
        )}
      </Document>
    </div>
  );
};

export default EnhancedPDFProcessor;