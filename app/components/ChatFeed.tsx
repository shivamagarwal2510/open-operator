"use client";

import { motion } from "framer-motion";
import { useState, useEffect, useCallback, useRef } from "react";
import { useWindowSize } from "usehooks-ts";
import Image from "next/image";
import { useAtom } from "jotai/react";
import { contextIdAtom } from "../atoms";
import posthog from "posthog-js";

interface ChatFeedProps {
  initialMessage?: string;
  onClose: () => void;
  url?: string;
}

export interface BrowserStep {
  text: string;
  reasoning: string;
  tool: "GOTO" | "ACT" | "EXTRACT" | "OBSERVE" | "CLOSE" | "WAIT" | "NAVBACK";
  instruction: string;
  stepNumber?: number;
}

interface ChatMessage {
  id: string;
  type: "user" | "system";
  content: string;
  steps?: BrowserStep[];
  timestamp: Date;
}

interface AgentState {
  sessionId: string | null;
  sessionUrl: string | null;
  steps: BrowserStep[];
  isLoading: boolean;
}

export default function ChatFeed({ initialMessage, onClose }: ChatFeedProps) {
  const [isLoading, setIsLoading] = useState(false);
  const { width } = useWindowSize();
  const isMobile = width ? width < 768 : false;
  const initializationRef = useRef(false);
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const [isAgentFinished, setIsAgentFinished] = useState(false);
  const [contextId, setContextId] = useAtom(contextIdAtom);
  const [inputMessage, setInputMessage] = useState("");
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [currentGoal, setCurrentGoal] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const agentStateRef = useRef<AgentState>({
    sessionId: null,
    sessionUrl: null,
    steps: [],
    isLoading: false,
  });

  const [uiState, setUiState] = useState<{
    sessionId: string | null;
    sessionUrl: string | null;
    steps: BrowserStep[];
  }>({
    sessionId: null,
    sessionUrl: null,
    steps: [],
  });

  const scrollToBottom = useCallback(() => {
    if (chatContainerRef.current) {
      chatContainerRef.current.scrollTop =
        chatContainerRef.current.scrollHeight;
    }
  }, []);

  useEffect(() => {
    if (
      uiState.steps.length > 0 &&
      uiState.steps[uiState.steps.length - 1].tool === "CLOSE"
    ) {
      // Mark current task as finished but keep session alive for follow-up commands
      setIsAgentFinished(true);
      setIsLoading(false);
      
      // Add completion message to chat
      if (currentGoal) {
        setChatMessages((prev) => [
          ...prev,
          {
            id: `system-${Date.now()}`,
            type: "system",
            content: `✅ Task completed: "${currentGoal}"`,
            steps: [...uiState.steps],
            timestamp: new Date(),
          },
        ]);
      }
      
      // Reset steps for next task but keep session
      agentStateRef.current = {
        ...agentStateRef.current,
        steps: [],
      };
      setUiState((prev) => ({
        ...prev,
        steps: [],
      }));
      
      // Focus input for next command
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [uiState.sessionId, uiState.steps, currentGoal]);

  useEffect(() => {
    scrollToBottom();
  }, [uiState.steps, chatMessages, scrollToBottom]);

  // Function to run a goal/task with the current session
  const runGoal = useCallback(async (goal: string, sessionId: string) => {
    setIsLoading(true);
    setIsAgentFinished(false);
    setCurrentGoal(goal);

    // Add user message to chat
    setChatMessages((prev) => [
      ...prev,
      {
        id: `user-${Date.now()}`,
        type: "user",
        content: goal,
        timestamp: new Date(),
      },
    ]);

    try {
      const response = await fetch("/api/agent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          goal,
          sessionId,
          action: "START",
        }),
      });

      const data = await response.json();
      posthog.capture("agent_start", {
        goal,
        sessionId,
        contextId,
      });

      if (data.success) {
        const newStep = {
          text: data.result.text,
          reasoning: data.result.reasoning,
          tool: data.result.tool,
          instruction: data.result.instruction,
          stepNumber: 1,
        };

        agentStateRef.current = {
          ...agentStateRef.current,
          steps: [newStep],
        };

        setUiState((prev) => ({
          ...prev,
          steps: [newStep],
        }));

        // Continue with subsequent steps
        while (true) {
          // Get next step from LLM
          const nextStepResponse = await fetch("/api/agent", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              goal,
              sessionId,
              previousSteps: agentStateRef.current.steps,
              action: "GET_NEXT_STEP",
            }),
          });

          const nextStepData = await nextStepResponse.json();

          if (!nextStepData.success) {
            throw new Error("Failed to get next step");
          }

          // Add the next step to UI immediately after receiving it
          const nextStep = {
            ...nextStepData.result,
            stepNumber: agentStateRef.current.steps.length + 1,
          };

          agentStateRef.current = {
            ...agentStateRef.current,
            steps: [...agentStateRef.current.steps, nextStep],
          };

          setUiState((prev) => ({
            ...prev,
            steps: agentStateRef.current.steps,
          }));

          // Break after adding the CLOSE step to UI
          if (nextStepData.done || nextStepData.result.tool === "CLOSE") {
            break;
          }

          // Execute the step
          const executeResponse = await fetch("/api/agent", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              sessionId,
              step: nextStepData.result,
              action: "EXECUTE_STEP",
            }),
          });

          const executeData = await executeResponse.json();

          posthog.capture("agent_execute_step", {
            goal,
            sessionId,
            contextId,
            step: nextStepData.result,
          });

          if (!executeData.success) {
            throw new Error("Failed to execute step");
          }

          if (executeData.done) {
            break;
          }
        }
      }
    } catch (error) {
      console.error("Goal execution error:", error);
      setChatMessages((prev) => [
        ...prev,
        {
          id: `error-${Date.now()}`,
          type: "system",
          content: `❌ Error: ${error instanceof Error ? error.message : "Failed to execute task"}`,
          timestamp: new Date(),
        },
      ]);
      setIsLoading(false);
    }
  }, [contextId]);

  // Handle new message submission
  const handleSubmitMessage = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    const message = inputMessage.trim();
    if (!message || isLoading) return;
    
    setInputMessage("");
    
    if (agentStateRef.current.sessionId) {
      await runGoal(message, agentStateRef.current.sessionId);
    }
  }, [inputMessage, isLoading, runGoal]);

  useEffect(() => {
    console.log("useEffect called");
    const initializeSession = async () => {
      if (initializationRef.current) return;
      initializationRef.current = true;

      if (initialMessage && !agentStateRef.current.sessionId) {
        setIsLoading(true);
        try {
          const sessionResponse = await fetch("/api/session", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              contextId: contextId,
            }),
          });
          const sessionData = await sessionResponse.json();

          if (!sessionData.success) {
            throw new Error(sessionData.error || "Failed to create session");
          }

          setContextId(sessionData.contextId);

          agentStateRef.current = {
            ...agentStateRef.current,
            sessionId: sessionData.sessionId,
            sessionUrl: sessionData.sessionUrl.replace(
              "https://www.browserbase.com/devtools-fullscreen/inspector.html",
              "https://www.browserbase.com/devtools-internal-compiled/index.html"
            ),
          };

          setUiState({
            sessionId: sessionData.sessionId,
            sessionUrl: sessionData.sessionUrl.replace(
              "https://www.browserbase.com/devtools-fullscreen/inspector.html",
              "https://www.browserbase.com/devtools-internal-compiled/index.html"
            ),
            steps: [],
          });

          // Run the initial goal
          await runGoal(initialMessage, sessionData.sessionId);
        } catch (error) {
          console.error("Session initialization error:", error);
          setIsLoading(false);
        }
      }
    };

    initializeSession();
  }, [initialMessage, contextId, runGoal, setContextId]);

  // Spring configuration for smoother animations
  const springConfig = {
    type: "spring",
    stiffness: 350,
    damping: 30,
  };

  const containerVariants = {
    hidden: { opacity: 0, scale: 0.95 },
    visible: {
      opacity: 1,
      scale: 1,
      transition: {
        ...springConfig,
        staggerChildren: 0.1,
      },
    },
    exit: {
      opacity: 0,
      scale: 0.95,
      transition: { duration: 0.2 },
    },
  };

  const messageVariants = {
    hidden: { opacity: 0, y: 20 },
    visible: { opacity: 1, y: 0 },
    exit: { opacity: 0, y: -20 },
  };

  return (
    <motion.div
      className="min-h-screen bg-gray-50 flex flex-col"
      variants={containerVariants}
      initial="hidden"
      animate="visible"
      exit="exit"
    >
      <motion.nav
        className="flex justify-between items-center px-8 py-4 bg-white border-b border-gray-200 shadow-sm"
        initial={{ y: -20, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.2 }}
      >
        <div className="flex items-center gap-2">
          <Image
            src="/favicon.svg"
            alt="Open Operator"
            className="w-8 h-8"
            width={32}
            height={32}
          />
          <span className="font-ppneue text-gray-900">Open Operator</span>
        </div>
        <motion.button
          onClick={onClose}
          className="px-4 py-2 hover:bg-gray-100 text-gray-600 hover:text-gray-900 transition-colors rounded-md font-ppsupply flex items-center gap-2"
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.98 }}
        >
          Close
          {!isMobile && (
            <kbd className="px-2 py-1 text-xs bg-gray-100 rounded-md">ESC</kbd>
          )}
        </motion.button>
      </motion.nav>
      <main className="flex-1 flex flex-col items-center p-6">
        <motion.div
          className="w-full max-w-[1280px] bg-white border border-gray-200 shadow-sm rounded-lg overflow-hidden"
          initial={{ y: 20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ delay: 0.3 }}
        >
          <div className="w-full h-12 bg-white border-b border-gray-200 flex items-center px-4">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded-full bg-red-500" />
              <div className="w-3 h-3 rounded-full bg-yellow-500" />
              <div className="w-3 h-3 rounded-full bg-green-500" />
            </div>
          </div>

          {(() => {
            console.log("Session URL:", uiState.sessionUrl);
            return null;
          })()}

          <div className="flex flex-col md:flex-row">
            {/* Browser View - Always show when session exists */}
            {uiState.sessionUrl && (
              <div className="flex-1 p-6 border-b md:border-b-0 md:border-l border-gray-200 order-first md:order-last">
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ delay: 0.4 }}
                  className="w-full aspect-video"
                >
                  <iframe
                    src={uiState.sessionUrl}
                    className="w-full h-full rounded-lg border border-gray-200"
                    sandbox="allow-same-origin allow-scripts allow-forms"
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    title="Browser Session"
                  />
                </motion.div>
              </div>
            )}

            {/* Chat Panel */}
            <div className="md:w-[400px] flex flex-col min-w-0 md:h-[calc(56.25vw-3rem)] md:max-h-[calc(100vh-12rem)]">
              {/* Chat Messages */}
              <div
                ref={chatContainerRef}
                className="flex-1 overflow-y-auto space-y-4 p-6"
              >
                {/* Chat History */}
                {chatMessages.map((message) => (
                  <motion.div
                    key={message.id}
                    variants={messageVariants}
                    initial="hidden"
                    animate="visible"
                    className={`p-4 rounded-lg font-ppsupply ${
                      message.type === "user"
                        ? "bg-blue-50 border border-blue-100"
                        : "bg-gray-50 border border-gray-200"
                    }`}
                  >
                    {message.type === "user" ? (
                      <>
                        <p className="font-semibold text-blue-700 text-sm mb-1">You</p>
                        <p>{message.content}</p>
                      </>
                    ) : (
                      <p className="text-gray-700">{message.content}</p>
                    )}
                    {message.steps && message.steps.length > 0 && (
                      <details className="mt-2">
                        <summary className="text-xs text-gray-500 cursor-pointer hover:text-gray-700">
                          View {message.steps.length} steps
                        </summary>
                        <div className="mt-2 space-y-2 pl-2 border-l-2 border-gray-200">
                          {message.steps.map((step, idx) => (
                            <div key={idx} className="text-xs text-gray-600">
                              <span className="font-medium">{step.tool}:</span> {step.text}
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </motion.div>
                ))}

                {/* Current Goal Indicator */}
                {currentGoal && !isAgentFinished && uiState.steps.length === 0 && (
                  <motion.div
                    variants={messageVariants}
                    className="p-4 bg-blue-50 border border-blue-100 rounded-lg font-ppsupply"
                  >
                    <p className="font-semibold text-blue-700 text-sm mb-1">You</p>
                    <p>{currentGoal}</p>
                  </motion.div>
                )}

                {/* Current Steps */}
                {uiState.steps.map((step, index) => (
                  <motion.div
                    key={`step-${index}`}
                    variants={messageVariants}
                    initial="hidden"
                    animate="visible"
                    className="p-4 bg-white border border-gray-200 rounded-lg font-ppsupply space-y-2"
                  >
                    <div className="flex justify-between items-center">
                      <span className="text-sm text-gray-500">
                        Step {step.stepNumber}
                      </span>
                      <span className={`px-2 py-1 rounded text-xs ${
                        step.tool === "CLOSE" 
                          ? "bg-green-100 text-green-700" 
                          : "bg-gray-100 text-gray-700"
                      }`}>
                        {step.tool}
                      </span>
                    </div>
                    <p className="font-medium">{step.text}</p>
                    <p className="text-sm text-gray-600">
                      <span className="font-semibold">Reasoning: </span>
                      {step.reasoning}
                    </p>
                  </motion.div>
                ))}

                {/* Loading Indicator */}
                {isLoading && uiState.steps.length === 0 && (
                  <motion.div
                    variants={messageVariants}
                    className="p-4 bg-gray-50 rounded-lg font-ppsupply"
                  >
                    <div className="flex items-center gap-2">
                      <div className="w-2 h-2 bg-orange-500 rounded-full animate-bounce" />
                      <div className="w-2 h-2 bg-orange-500 rounded-full animate-bounce" style={{ animationDelay: "0.1s" }} />
                      <div className="w-2 h-2 bg-orange-500 rounded-full animate-bounce" style={{ animationDelay: "0.2s" }} />
                      <span className="ml-2 text-gray-600">Starting task...</span>
                    </div>
                  </motion.div>
                )}

                {/* Ready for next command */}
                {isAgentFinished && !isLoading && (
                  <motion.div
                    variants={messageVariants}
                    initial="hidden"
                    animate="visible"
                    className="p-4 bg-green-50 border border-green-200 rounded-lg font-ppsupply text-center"
                  >
                    <p className="text-green-700">Ready for next command! 🎯</p>
                  </motion.div>
                )}
              </div>

              {/* Chat Input */}
              <div className="p-4 border-t border-gray-200 bg-white">
                <form onSubmit={handleSubmitMessage} className="flex gap-2">
                  <input
                    ref={inputRef}
                    type="text"
                    value={inputMessage}
                    onChange={(e) => setInputMessage(e.target.value)}
                    placeholder={isLoading ? "Processing..." : "Type your next command..."}
                    disabled={isLoading || !uiState.sessionId}
                    className="flex-1 px-4 py-2 border border-gray-200 rounded-lg text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#FF3B00] focus:border-transparent font-ppsupply disabled:bg-gray-100 disabled:cursor-not-allowed"
                  />
                  <motion.button
                    type="submit"
                    disabled={isLoading || !inputMessage.trim() || !uiState.sessionId}
                    className="px-4 py-2 bg-[#FF3B00] text-white rounded-lg font-ppsupply hover:bg-[#e63500] disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors"
                    whileHover={{ scale: isLoading ? 1 : 1.02 }}
                    whileTap={{ scale: isLoading ? 1 : 0.98 }}
                  >
                    {isLoading ? (
                      <span className="flex items-center gap-2">
                        <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                        </svg>
                      </span>
                    ) : (
                      "Send"
                    )}
                  </motion.button>
                </form>
                <p className="text-xs text-gray-400 mt-2 text-center">
                  Press Enter to send • Browser session stays active
                </p>
              </div>
            </div>
          </div>
        </motion.div>
      </main>
    </motion.div>
  );
}
