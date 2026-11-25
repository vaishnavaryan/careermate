const chatForm = document.getElementById("chat-form");
const userInput = document.getElementById("user-input");
const chatBox = document.getElementById("chat-box");
const sendBtn = document.getElementById("send-btn");
const clearBtn = document.getElementById("clear-btn");

function addMessage(text, className) {
  const line = document.createElement("p");
  line.className = className;
  line.textContent = text;
  chatBox.appendChild(line);
  chatBox.scrollTop = chatBox.scrollHeight;
  return line;
}

async function sendMessage(message) {
  message = message.trim();
  if (!message) return;

  addMessage("You: " + message, "user");
  userInput.value = "";
  sendBtn.disabled = true;

  const loading = addMessage("CareerMate AI is thinking...", "bot");

  try {
    const response = await fetch("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: message })
    });

    const data = await response.json();
    loading.remove();

    if (response.ok) {
      addMessage("CareerMate AI: " + data.reply, "bot");
    } else {
      addMessage(data.error || "Something went wrong.", "error");
    }
  } catch (error) {
    loading.remove();
    addMessage("Cannot connect to server. Please run node server.js.", "error");
  }

  sendBtn.disabled = false;
  userInput.focus();
}

chatForm.addEventListener("submit", function(event) {
  event.preventDefault();
  sendMessage(userInput.value);
});

document.querySelectorAll(".topics button").forEach(function(button) {
  button.addEventListener("click", function() {
    sendMessage(button.dataset.question);
  });
});

clearBtn.addEventListener("click", function() {
  chatBox.innerHTML = "";
  addMessage("Chat cleared. Ask me a career or placement question.", "bot");
});
