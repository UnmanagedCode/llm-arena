import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;

import com.google.gson.JsonParser;

/**
 * Serves a saved replay (a game.json produced by SolutionRunner) in the
 * CodinGame web viewer, without re-simulating anything.
 *
 * GameRunner.start(port) is just `runGame(); new Renderer(port).render(players.size(),
 * getJSONResult())`. This replicates the second half against a replay loaded
 * from disk: Renderer.render() deploys the view assets, writes the JSON to
 * game.json, and serves it over Undertow (blocking until killed).
 *
 * com.codingame.gameengine.runner.Renderer is package-private, so it is reached
 * by reflection (its constructor and render(int, String) are public).
 *
 * Must run with the working directory set to challenge/ (so the runner finds
 * src/main/resources/view, exactly like `make run`).
 *
 * Args:
 *   [0] port            (e.g. 8888)
 *   [1] replay json path
 */
public class ReplayServer {
    public static void main(String[] args) throws Exception {
        if (args.length < 2) {
            System.err.println("usage: ReplayServer <port> <replay.json>");
            System.exit(2);
        }
        int port = Integer.parseInt(args[0]);
        String json = new String(Files.readAllBytes(Paths.get(args[1])), StandardCharsets.UTF_8);

        // Player count drives the viewer's player panel; read it from the replay.
        int playerCount = 2;
        try {
            playerCount = JsonParser.parseString(json).getAsJsonObject().getAsJsonArray("agents").size();
        } catch (Exception ignored) {
            // fall back to 2 (this is a 2-player game)
        }

        System.err.println("Serving replay " + args[1] + " at http://localhost:" + port + "/test.html");

        Class<?> rendererClass = Class.forName("com.codingame.gameengine.runner.Renderer");
        Constructor<?> ctor = rendererClass.getDeclaredConstructor(int.class);
        ctor.setAccessible(true);
        Object renderer = ctor.newInstance(port);
        Method render = rendererClass.getDeclaredMethod("render", int.class, String.class);
        render.setAccessible(true);
        render.invoke(renderer, playerCount, json); // blocks, serving the viewer
    }
}
