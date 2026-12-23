const chat = document.querySelector("#chat");
const suggestions = document.querySelector("#suggestions");
const form = document.querySelector("#chat-form");
const input = document.querySelector("#user-input");
const sendButton = form.querySelector("button[type='submit']");

function addMessage(text, sender) {
  const message = document.createElement("div");
  message.className = `message ${sender}`;

  if (sender === "bot") {
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = "🎓";
    message.appendChild(avatar);
  }

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  message.appendChild(bubble);

  chat.appendChild(message);
  chat.scrollTop = chat.scrollHeight;
  return message;
}

async function sendQuestion(question) {
  const cleanQuestion = question.trim();

  if (!cleanQuestion) {
    return;
  }

  addMessage(cleanQuestion, "user");
  if (suggestions) {
    suggestions.hidden = true;
  }

  input.value = "";
  input.disabled = true;
  sendButton.disabled = true;

  const typingMessage = addMessage("Typing...", "bot");

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ question: cleanQuestion })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "The request failed.");
    }

    typingMessage.querySelector(".bubble").textContent = data.answer;
  } catch (error) {
    typingMessage.querySelector(".bubble").textContent =
      "Sorry, I couldn't connect to the chatbot server. Please try again.";
    console.error("Chat request failed:", error);
  } finally {
    input.disabled = false;
    sendButton.disabled = false;
    chat.scrollTop = chat.scrollHeight;
    input.focus();
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  sendQuestion(input.value);
});

if (suggestions) {
  suggestions.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-question]");
    if (!button) return;
    sendQuestion(button.dataset.question);
  });
}
