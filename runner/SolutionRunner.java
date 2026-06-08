import java.util.LinkedHashMap;
import java.util.Map;

import com.codingame.gameengine.runner.MultiplayerGameRunner;
import com.codingame.gameengine.runner.simulate.GameResult;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;

/**
 * Headless game launcher for the challenge-mcp `test` tool.
 *
 * Unlike challenge/src/test/java/Main.java (which calls start(8888) and blocks
 * serving the web viewer), this calls simulate() to run one game to completion
 * and prints the result as a single JSON object on stdout, then exits.
 *
 * Must be run with the working directory set to the challenge/ folder so that
 * relative agent commands (e.g. "python3 config/Boss.py") resolve.
 *
 * Args:
 *   [0] player 0 command   (e.g. "dotnet /abs/path/solution.dll")
 *   [1] player 0 name
 *   [2] player 1 command
 *   [3] player 1 name
 *   [4] seed (optional, long; "" for none)
 *   [5] replay output path (optional): the full game.json replay is written
 *       here so the match can be re-opened in the web UI (see ReplayServer).
 */
public class SolutionRunner {
    public static void main(String[] args) {
        if (args.length < 4) {
            System.err.println("usage: SolutionRunner <p0cmd> <p0name> <p1cmd> <p1name> [seed]");
            System.exit(2);
        }

        String p0cmd = args[0];
        String p0name = args[1];
        String p1cmd = args[2];
        String p1name = args[3];

        MultiplayerGameRunner runner = new MultiplayerGameRunner();
        if (args.length >= 5 && !args[4].isEmpty()) {
            runner.setSeed(Long.parseLong(args[4]));
        }
        runner.addAgent(p0cmd, p0name);
        runner.addAgent(p1cmd, p1name);

        GameResult res = runner.simulate();

        // Capture the full replay (the exact game.json the web UI consumes).
        // simulate() runs the game and populates the runner's internal
        // GameResultDto, which getJSONResult() serializes with Gson — the same
        // string start(port) would have served. Reach it by reflection since
        // both the field and the method are package-private.
        String replayPath = args.length >= 6 ? args[5] : "";
        if (!replayPath.isEmpty()) {
            try {
                // GameRunner is package-private, so reach it by name.
                Class<?> grClass = Class.forName("com.codingame.gameengine.runner.GameRunner");
                java.lang.reflect.Method m = grClass.getDeclaredMethod("getJSONResult");
                m.setAccessible(true);
                String replayJson = (String) m.invoke(runner);
                java.nio.file.Files.write(
                    java.nio.file.Paths.get(replayPath),
                    replayJson.getBytes(java.nio.charset.StandardCharsets.UTF_8)
                );
            } catch (Exception e) {
                System.err.println("Failed to write replay to " + replayPath + ": " + e);
            }
        }

        // Build a clean, stable output object (names paired with player indices).
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("failCause", res.failCause);
        out.put("metadata", res.metadata);

        Map<String, Object> players = new LinkedHashMap<>();
        addPlayer(players, "0", p0name, res);
        addPlayer(players, "1", p1name, res);
        out.put("players", players);

        out.put("scores", res.scores);     // Map<Integer,Integer> -> {"0":n,"1":n}
        out.put("errors", res.errors);     // per-agent stderr lines
        out.put("summaries", res.summaries);

        // Convenience winner field: highest score; null on tie.
        Integer s0 = res.scores != null ? res.scores.get(0) : null;
        Integer s1 = res.scores != null ? res.scores.get(1) : null;
        String winner = null;
        if (s0 != null && s1 != null) {
            if (s0 > s1) winner = p0name;
            else if (s1 > s0) winner = p1name;
            else winner = "tie";
        }
        out.put("winner", winner);

        Gson gson = new GsonBuilder().serializeNulls().create();
        // Sentinel markers make the JSON easy for the MCP server to extract even
        // if the engine writes incidental noise to stdout.
        System.out.println("---SOLUTIONRUNNER-JSON-BEGIN---");
        System.out.println(gson.toJson(out));
        System.out.println("---SOLUTIONRUNNER-JSON-END---");
        System.out.flush();
        // simulate() may leave engine threads alive; force a clean exit.
        System.exit(0);
    }

    private static void addPlayer(Map<String, Object> players, String idx, String name, GameResult res) {
        Map<String, Object> p = new LinkedHashMap<>();
        p.put("name", name);
        p.put("index", Integer.parseInt(idx));
        players.put(idx, p);
    }
}
