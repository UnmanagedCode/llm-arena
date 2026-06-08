using System;
using System.Collections.Generic;
using System.Linq;

// SnakeBot solution — baseline skeleton.
//
// Protocol (see ../../prompt.v4.md and ../../challenge/config/stub.txt):
//   Init:
//     myId               int   (0 or 1)
//     width              int
//     height             int
//     <height> lines     grid rows of <width> chars ('#' = platform, '.' = free)
//     snakebotsPerPlayer int
//     <n> lines          my snakebot ids
//     <n> lines          opponent snakebot ids
//   Each turn:
//     powerSourceCount   int
//     <k> lines          "x y" power source coordinates
//     snakebotCount      int
//     <m> lines          "snakebotId body"  body = colon-separated "x,y" parts, head first
//   Output: one line, >=1 action separated by ';':
//     "<id> UP|DOWN|LEFT|RIGHT [debug text]", "MARK x y" (<=4), or "WAIT".
//
// This baseline parses the full protocol and issues WAIT (a valid no-op).
// Replace ChooseActions() with your strategy.

class Solution
{
    static int Width, Height, MyId;
    static string[] Grid = Array.Empty<string>();
    static List<int> MySnakebots = new();
    static List<int> OppSnakebots = new();

    struct Snakebot
    {
        public int Id;
        public (int x, int y)[] Body; // Body[0] is the head
    }

    static void Main()
    {
        MyId = int.Parse(ReadLine());
        Width = int.Parse(ReadLine());
        Height = int.Parse(ReadLine());

        Grid = new string[Height];
        for (int i = 0; i < Height; i++) Grid[i] = ReadLine();

        int snakebotsPerPlayer = int.Parse(ReadLine());
        for (int i = 0; i < snakebotsPerPlayer; i++) MySnakebots.Add(int.Parse(ReadLine()));
        for (int i = 0; i < snakebotsPerPlayer; i++) OppSnakebots.Add(int.Parse(ReadLine()));

        // Game loop.
        while (true)
        {
            string line = Console.ReadLine();
            if (line == null) break; // referee closed the pipe -> game over
            int powerSourceCount = int.Parse(line.Trim());

            var powerSources = new List<(int x, int y)>();
            for (int i = 0; i < powerSourceCount; i++)
            {
                var t = ReadLine().Split(' ', StringSplitOptions.RemoveEmptyEntries);
                powerSources.Add((int.Parse(t[0]), int.Parse(t[1])));
            }

            int snakebotCount = int.Parse(ReadLine());
            var snakebots = new List<Snakebot>();
            for (int i = 0; i < snakebotCount; i++)
            {
                var parts = ReadLine().Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
                int id = int.Parse(parts[0]);
                var body = parts[1]
                    .Split(':', StringSplitOptions.RemoveEmptyEntries)
                    .Select(c =>
                    {
                        var xy = c.Split(',');
                        return (int.Parse(xy[0]), int.Parse(xy[1]));
                    })
                    .ToArray();
                snakebots.Add(new Snakebot { Id = id, Body = body });
            }

            string action = ChooseActions(powerSources, snakebots);
            Console.WriteLine(action);
            Console.Out.Flush();
        }
    }

    // Strategy hook. Return one line with >=1 ';'-separated action.
    static string ChooseActions(List<(int x, int y)> powerSources, List<Snakebot> snakebots)
    {
        // Starter behaviour: do nothing. Build your strategy here.
        // Snakebots you control are those whose Id is in MySnakebots.
        // Anything written to stderr is captured to test.stderr.txt for debugging.
        Console.Error.WriteLine($"powerSources={powerSources.Count} snakebots={snakebots.Count}");
        return "WAIT";
    }

    // Read a non-null line; throw on EOF so parsing bugs surface clearly.
    static string ReadLine()
    {
        string line = Console.ReadLine();
        if (line == null) throw new Exception("Unexpected end of input");
        return line;
    }
}
