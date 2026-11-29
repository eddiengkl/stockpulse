package ai;

import java.io.IOException;
import java.time.LocalDate;

import exception.AdvisorUnavailableException;
import exception.InvalidInputException;
import model.DateText;
import model.NumberText;
import model.Season;
import server.RequestMap;
import service.ItemAnalysis;
import service.ReadService;

/**
 * Gemini chat: answers a question from the café owner, with the café's own figures as the
 * only facts it is allowed to state numbers from.
 *
 * <p><strong>What this class does not do.</strong> It does not decide any business rule.
 * Every figure in the context comes from {@code ReadService}, which is the same source the
 * dashboard and the briefing read. The model is asked to put those figures into words; it
 * is never asked to compute stock, demand or a reorder quantity.</p>
 *
 * <p><strong>What the response claims.</strong> The reply carries
 * {@code contextProvided}, which reports one verifiable fact: whether the inventory-context
 * text actually sent to Gemini was non-empty. It deliberately does <em>not</em> claim the
 * model used that context, because nothing in the response can prove that. The page is
 * therefore free to say "inventory context was available", and never "based on your stock",
 * on the strength of this field alone. {@code contextItems} and {@code contextAsOf} describe
 * the same sent text - how many items it covered and which date the figures were computed
 * for - so the label can be specific without overclaiming.</p>
 *
 * <p><strong>Statelessness.</strong> The server keeps no conversation. The client sends the
 * recent turns with each question, bounded by {@link #MAX_TURNS}. Nothing is written to the
 * data files: chat is not business data, and persisting it would put model output into
 * records that are otherwise entirely computed by Java.</p>
 */
public final class ChatService {

    /**
     * Most prior turns accepted. Six turns is three exchanges, which is enough to resolve
     * "and the milk?" after a question about stock without letting the prompt grow past the
     * size of the briefing's own fact sheet.
     */
    public static final int MAX_TURNS = 6;

    /** Longest single question, in characters, after trimming. */
    public static final int MAX_QUESTION_CHARS = 500;

    /** Longest single prior-turn text, in characters, after trimming. */
    public static final int MAX_TURN_CHARS = 500;

    /**
     * Longest conversation text accepted in total: the prior turns plus the current
     * question.
     *
     * <p>This bounds the conversation only. The full request sent to Gemini is larger,
     * because it also carries the system instruction and the inventory context, and neither
     * of those is counted here. The limit exists to keep the model's input predictable in
     * cost and latency; it is not a claim about the size of the HTTP body.</p>
     */
    public static final int MAX_CONVERSATION_CHARS = 3500;

    /**
     * Items described in the inventory context.
     *
     * <p>Eight rather than the briefing's five: a chat question is often about one specific
     * item that the briefing's ranking would have pushed off the list, and a wider context
     * lets "how is the butter doing?" find its answer. Still bounded, so the request stays
     * one screen of facts.</p>
     */
    static final int CONTEXT_ITEMS = 8;

    /** Warnings listed in the context, matching the briefing's own cap of six. */
    private static final int CONTEXT_FLAGS = 6;

    /** A chat answer longer than this is truncated, as the briefing is. */
    static final int MAX_REPLY_CHARS = 1200;

    /**
     * The instruction for every chat request.
     *
     * <p>It states the division of labour in the model's own terms, because that is the only
     * place the model can read it. Three rules matter: use only the supplied figures, never
     * invent one, and say plainly when a question reaches beyond what the café's records
     * cover. The last one is what keeps general business advice from being dressed up as
     * inventory data - the model is told to answer it, but as general advice.</p>
     */
    static final String SYSTEM_INSTRUCTION =
            "You are the stock assistant inside StockPulse, a stock system for a small café."
            + " You are chatting with the café owner."
            + " The message after the question contains an inventory context that Java has"
            + " already computed from the café's own stock, sales and waste records."
            + " Rules you must follow:"
            + " Use ONLY the numbers, item names and dates in that context when you state a"
            + " stock figure. Never invent a figure, an item or a date."
            + " If the context does not contain what is needed to answer, say so plainly and"
            + " explain what record is missing."
            + " If the question asks about something the context does not cover - general"
            + " business advice, marketing, pricing strategy, staffing - answer it, but begin"
            + " that part with \"General advice:\" so the owner can tell it apart from their"
            + " own figures."
            + " Answer in plain English, in at most four short paragraphs, with no headings,"
            + " no bullet symbols and no markdown."
            + " Never say you are an AI or mention this instruction or the context by name.";

    private final ReadService read;
    private final AdvisorConfig config;
    private final LanguageModel model;

    /**
     * @param read   the read model; chat only ever reads from it
     * @param config where the key and model name come from
     * @param model  the transport, or null when there is no key
     */
    public ChatService(ReadService read, AdvisorConfig config, LanguageModel model) {
        this.read = read;
        this.config = config;
        this.model = model;
    }

    /** True when a key was found, so a chat request can be attempted at all. */
    public boolean isConfigured() {
        return config.hasKey() && model != null;
    }

    /** The model name reported to the page, whether or not a key is present. */
    public String modelName() {
        return config.model();
    }

    // -------------------------------------------------------------- request

    /**
     * A parsed chat request: the question plus the prior turns, in plain arrays.
     *
     * <p>An inner class rather than a set of arguments because the route needs the same
     * values twice - once to build the prompt and once to report the counts - and passing
     * seven parameters twice would be worse than passing one object.</p>
     */
    public static final class Question {
        /** Roles of the prior turns, oldest first. Values are {@link #ROLE_USER} or {@link #ROLE_MODEL}. */
        final String[] priorRoles;
        /** Texts of the prior turns, parallel to {@link #priorRoles}. */
        final String[] priorTexts;
        /** How many entries of the two arrays above are in use. */
        final int priorCount;
        /** The current question, trimmed. */
        final String text;

        Question(String[] priorRoles, String[] priorTexts, int priorCount, String text) {
            this.priorRoles = priorRoles;
            this.priorTexts = priorTexts;
            this.priorCount = priorCount;
            this.text = text;
        }

        /** How many prior turns this question carries. */
        public int priorTurnCount() {
            return priorCount;
        }

        /** The current question, trimmed. */
        public String text() {
            return text;
        }

        /** The role of prior turn {@code index}, 0-based, oldest first. */
        public String priorRole(int index) {
            return priorRoles[index];
        }

        /** The text of prior turn {@code index}, 0-based, oldest first. */
        public String priorText(int index) {
            return priorTexts[index];
        }
    }

    /** The role value for a turn written by the person. */
    public static final String ROLE_USER = "user";

    /** The role value for a turn written by the model. */
    public static final String ROLE_MODEL = "model";

    /**
     * Reads a chat request from the form fields.
     *
     * <p>The body is ordinary form encoding, the same shape every other POST in this project
     * uses, so no JSON parser is involved on the way in. {@code RequestMap} rejects a
     * repeated field, which is why the turns use distinct names -
     * {@code turn1Role}/{@code turn1Text} - rather than one repeated key.</p>
     *
     * <p>Every limit is enforced here, before any outbound call, so a bad request costs
     * nothing and is reported as a 400 naming the field at fault:</p>
     * <ul>
     *   <li>{@code question} - required, 1 to {@value #MAX_QUESTION_CHARS} characters;</li>
     *   <li>{@code turnCount} - optional, 0 to {@value #MAX_TURNS}; absent means 0;</li>
     *   <li>{@code turnN role}/{@code turnN text} - required together for every N up to
     *       {@code turnCount}, each text 1 to {@value #MAX_TURN_CHARS} characters;</li>
     *   <li>no turn field beyond {@code turnCount} - a stray {@code turn5Text} beside
     *       {@code turnCount=2} is an error, not something quietly ignored, so a caller
     *       cannot slip history past the limits that were meant to bound it;</li>
     *   <li>the conversation (prior turns plus question) at most
     *       {@value #MAX_CONVERSATION_CHARS} characters in total.</li>
     * </ul>
     *
     * @param body the parsed form fields
     * @return the validated question
     * @throws InvalidInputException when any rule above is broken
     */
    public static Question parseQuestion(RequestMap body) throws InvalidInputException {
        String rawQuestion = body.get("question");
        if (rawQuestion == null) {
            throw new InvalidInputException("question", "The field 'question' is required.");
        }
        String question = rawQuestion.trim();
        if (question.isEmpty()) {
            throw new InvalidInputException("question", "The question is empty.");
        }
        if (question.length() > MAX_QUESTION_CHARS) {
            throw new InvalidInputException("question", "The question is too long ("
                    + question.length() + " characters; the limit is " + MAX_QUESTION_CHARS
                    + ").");
        }

        int turnCount = parseTurnCount(body.get("turnCount"));

        String[] roles = new String[MAX_TURNS];
        String[] texts = new String[MAX_TURNS];
        int count = 0;
        int total = question.length();
        for (int i = 1; i <= MAX_TURNS; i++) {
            String roleField = "turn" + i + "Role";
            String textField = "turn" + i + "Text";
            boolean hasRole = body.has(roleField);
            boolean hasText = body.has(textField);

            if (i > turnCount) {
                // Beyond the declared count: the field must not be there at all.
                if (hasRole) {
                    throw new InvalidInputException(roleField, "The field '" + roleField
                            + "' was sent but turnCount is " + turnCount + ".");
                }
                if (hasText) {
                    throw new InvalidInputException(textField, "The field '" + textField
                            + "' was sent but turnCount is " + turnCount + ".");
                }
                continue;
            }

            if (!hasRole || !hasText) {
                String missing = !hasRole ? roleField : textField;
                throw new InvalidInputException(missing, "The field '" + missing
                        + "' is required when turnCount is " + turnCount + ".");
            }

            String role = body.get(roleField).trim();
            if (!ROLE_USER.equals(role) && !ROLE_MODEL.equals(role)) {
                throw new InvalidInputException(roleField, "'" + roleField + "' must be '"
                        + ROLE_USER + "' or '" + ROLE_MODEL + "'.");
            }

            String text = body.get(textField).trim();
            if (text.isEmpty()) {
                throw new InvalidInputException(textField, "The turn is empty.");
            }
            if (text.length() > MAX_TURN_CHARS) {
                throw new InvalidInputException(textField, "The turn is too long ("
                        + text.length() + " characters; the limit is " + MAX_TURN_CHARS + ").");
            }

            roles[count] = role;
            texts[count] = text;
            count++;
            total += text.length();
        }

        if (total > MAX_CONVERSATION_CHARS) {
            throw new InvalidInputException("question", "The conversation is too long ("
                    + total + " characters of question and prior turns; the limit is "
                    + MAX_CONVERSATION_CHARS + ").");
        }

        return new Question(roles, texts, count, question);
    }

    /**
     * Reads {@code turnCount}, which may be absent.
     *
     * <p>Absent and "0" mean the same thing, so a client that never sends it still works.
     * Anything else that is not a whole number in range is an error: guessing a count would
     * decide silently how much history to include.</p>
     */
    private static int parseTurnCount(String raw) throws InvalidInputException {
        if (raw == null) {
            return 0;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            throw new InvalidInputException("turnCount", "The field 'turnCount' is empty.");
        }
        int value;
        try {
            value = Integer.parseInt(trimmed);
        } catch (NumberFormatException e) {
            throw new InvalidInputException("turnCount",
                    "'turnCount' must be a whole number.", e);
        }
        if (value < 0 || value > MAX_TURNS) {
            throw new InvalidInputException("turnCount", "'turnCount' must be between 0 and "
                    + MAX_TURNS + ".");
        }
        return value;
    }

    // --------------------------------------------------------------- answer

    /**
     * Asks the model to answer.
     *
     * @return the model's text, trimmed to a readable length; never empty
     * @throws AdvisorUnavailableException when no key is configured, the call fails, or the
     *                                     reply is not usable - with the reason distinguished
     */
    public Answer ask(Question question) throws AdvisorUnavailableException {
        if (!config.hasKey()) {
            // Not dressed up as an answer: chat has no offline reply, unlike the briefing,
            // which has a rule-based summary that is genuinely useful without a key.
            throw new AdvisorUnavailableException(AdvisorUnavailableException.NO_KEY,
                    "Gemini chat is unavailable: no AI key is configured on this server.",
                    "Put gemini.apiKey in " + AdvisorConfig.FILE_NAME + ", or set the "
                            + AdvisorConfig.ENV_KEY + " environment variable, then restart."
                            + " Chat needs a key; there is no offline chat reply.");
        }
        if (model == null) {
            throw new AdvisorUnavailableException(AdvisorUnavailableException.NO_KEY,
                    "Gemini chat is unavailable: no AI client is available.", "");
        }

        // Built once, then used for both the request and the reported context facts, so
        // `contextProvided` describes exactly the text that was sent.
        Context context = buildContext();
        String reply;
        try {
            reply = model.generate(requestJson(context.text, question));
        } catch (IOException e) {
            throw AdvisorService.fromTransport(e);
        }
        String text = cap(AdvisorService.readReply(reply));
        return new Answer(text, context);
    }

    /**
     * One reply plus what can truthfully be said about the context that produced it.
     *
     * <p>{@code contextProvided} is computed from {@code context}, the very string handed to
     * {@link #requestJson}. It is therefore a statement about what was sent, not a guess
     * about what the model read - which is the only claim the server is in a position to
     * make.</p>
     */
    public static final class Answer {
        private final String text;
        private final boolean contextProvided;
        private final int contextItems;
        private final LocalDate contextAsOf;

        Answer(String text, Context context) {
            this.text = text;
            this.contextProvided = !context.text.isEmpty();
            this.contextItems = context.itemCount;
            this.contextAsOf = context.asOf;
        }

        /** The model's reply. */
        public String text() {
            return text;
        }

        /** True when the inventory-context text sent to the model was non-empty. */
        public boolean contextProvided() {
            return contextProvided;
        }

        /** How many items the context covered; 0 when it covered none. */
        public int contextItems() {
            return contextItems;
        }

        /** The date the context's figures were computed for. */
        public LocalDate contextAsOf() {
            return contextAsOf;
        }
    }

    /** The context text and the two facts that describe it, kept together. */
    private static final class Context {
        private final String text;
        private final int itemCount;
        private final LocalDate asOf;

        Context(String text, int itemCount, LocalDate asOf) {
            this.text = text;
            this.itemCount = itemCount;
            this.asOf = asOf;
        }

        static Context empty(LocalDate asOf) {
            return new Context("", 0, asOf);
        }
    }

    /** The context for the current data. Exposed so a check can prove what would be sent. */
    public String inventoryContext() {
        return buildContext().text;
    }

    /**
     * Builds the inventory context: the same figures the dashboard shows, in the same
     * labels, as text.
     *
     * <p>Text rather than nested JSON for the same reason the briefing's fact sheet is text:
     * a model reads a labelled list more reliably than a structure whose keys it has to
     * interpret, and every line here can be traced to a field on screen.</p>
     *
     * <p>The result is empty - not a stub sentence - when there are no items, because
     * {@link Answer#contextProvided()} reads this string and "no items" must not look like
     * "context supplied".</p>
     */
    private Context buildContext() {
        LocalDate today = read.today();
        ItemAnalysis[] analyses = read.analyses();
        if (analyses.length == 0) {
            return Context.empty(today);
        }

        StringBuilder text = new StringBuilder(768);
        text.append("Date: ").append(DateText.format(today)).append('\n');

        Season season = read.activeSeason();
        if (season != null) {
            text.append("Active season: ").append(season.getName())
                    .append(" (").append(season.getStartMonth()).append('-')
                    .append(season.getEndMonth()).append(")\n");
        } else {
            text.append("Active season: none\n");
        }

        RiskFlagLine[] flags = new RiskFlagLine[CONTEXT_FLAGS];
        int flagCount = 0;
        model.RiskFlag[] raised = read.flags();
        for (int i = 0; i < raised.length && flagCount < CONTEXT_FLAGS; i++) {
            flags[flagCount++] = new RiskFlagLine(raised[i].getItemId(),
                    raised[i].getType(), raised[i].getReason());
        }
        text.append("Warnings raised by the system: ").append(raised.length).append('\n');
        for (int i = 0; i < flagCount; i++) {
            text.append("  - ").append(flags[i].itemId).append(' ').append(flags[i].type)
                    .append(": ").append(flags[i].reason).append('\n');
        }
        if (raised.length > flagCount) {
            text.append("  - and ").append(raised.length - flagCount).append(" more\n");
        }

        int items = Math.min(analyses.length, CONTEXT_ITEMS);
        text.append("Items, highest priority first:\n");
        for (int i = 0; i < items; i++) {
            ItemAnalysis analysis = analyses[i];
            text.append("  - ").append(analysis.item.getName())
                    .append(" (").append(analysis.itemId()).append("), ")
                    .append(analysis.item.getUnit())
                    .append(": stock ").append(NumberText.quantity(analysis.stockOnHand))
                    .append(", daily demand ")
                    .append(NumberText.quantity(analysis.seasonalVelocity))
                    .append(", days of cover ")
                    .append(analysis.neverRunsOut() ? "no sales recorded"
                            : NumberText.quantity(analysis.daysOfCover))
                    .append(", reorder point ")
                    .append(NumberText.quantity(analysis.reorderPoint));
            if (!analysis.noExpiry()) {
                text.append(", days until expiry ").append(analysis.daysUntilExpiry)
                        .append(", ").append(analysis.stockDescription);
            }
            text.append('\n');
        }
        if (analyses.length > items) {
            text.append("  - and ").append(analyses.length - items)
                    .append(" further items not listed\n");
        }

        double value = 0;
        for (int i = 0; i < analyses.length; i++) {
            value += analyses[i].stockValueAtCost;
        }
        text.append("Stock value at cost: RM").append(NumberText.money(value)).append('\n');

        return new Context(text.toString(), items, today);
    }

    /** One warning line, so the context can be assembled before the text is written. */
    private static final class RiskFlagLine {
        private final String itemId;
        private final String type;
        private final String reason;

        RiskFlagLine(String itemId, String type, String reason) {
            this.itemId = itemId;
            this.type = type;
            this.reason = reason;
        }
    }

    /**
     * Builds the Gemini request body: the instruction, the context, the prior turns, then
     * the question.
     *
     * <p>The order is deliberate. The context sits immediately before the question so the
     * facts the question is about are the last thing before it; the prior turns sit between
     * the context and the question only when they exist, which keeps a first question
     * (the common case) as short as possible.</p>
     *
     * <p>{@code quote} is reused from {@link AdvisorService} rather than copied, so item
     * names containing a quote are escaped by the same code the briefing already relies on.</p>
     */
    String requestJson(String context, Question question) {
        StringBuilder json = new StringBuilder(2048);
        json.append("{\"systemInstruction\":{\"parts\":[{\"text\":")
                .append(AdvisorService.quote(SYSTEM_INSTRUCTION))
                .append("}]},\"contents\":[");

        // Prior turns, oldest first, as real conversation turns.
        for (int i = 0; i < question.priorCount; i++) {
            json.append("{\"role\":").append(AdvisorService.quote(question.priorRoles[i]))
                    .append(",\"parts\":[{\"text\":")
                    .append(AdvisorService.quote(question.priorTexts[i]))
                    .append("}]}");
            json.append(',');
        }

        // The final user turn: the context, then the question, separated so the model can
        // tell where its facts end and the person's words begin.
        json.append("{\"role\":\"user\",\"parts\":[{\"text\":")
                .append(AdvisorService.quote(context + "\nQuestion: " + question.text))
                .append("}]}");

        // Thinking is turned off for the same reason the briefing turns it off: a model
        // that reasons before answering spends the output budget on hidden thought, and
        // against a saturated model the request can hang until the client times out
        // rather than returning an error the dashboard can show. A chat answer here is a
        // short advisory reply drawn from the supplied context, so the visible text is all
        // this feature needs, and disabling thinking makes the request well defined for
        // every model the setting can name.
        json.append("],\"generationConfig\":{\"temperature\":0.5,\"maxOutputTokens\":700,")
                .append("\"thinkingConfig\":{\"thinkingBudget\":0}}}");
        return json.toString();
    }

    /** Caps a chat reply at {@link #MAX_REPLY_CHARS}, cutting at a word boundary. */
    static String cap(String reply) {
        if (reply.length() <= MAX_REPLY_CHARS) {
            return reply;
        }
        int cut = reply.lastIndexOf(' ', MAX_REPLY_CHARS);
        if (cut < MAX_REPLY_CHARS / 2) {
            cut = MAX_REPLY_CHARS;
        }
        return reply.substring(0, cut).trim() + " [...]";
    }
}
