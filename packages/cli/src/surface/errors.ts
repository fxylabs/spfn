/**
 * A failure the surface client foresaw, in words for whoever runs the command
 *
 * The app refused the manifest request or answered something that is not a
 * manifest, the app could not be reached, or a command's input does not fit its
 * path. Its message is terminal-safe: text that came from the app or the network
 * is cleaned where it enters. Anything else the client throws is a bug, not a
 * failure it has words for.
 */
export class SurfaceClientError extends Error
{
    constructor(message: string, options?: ErrorOptions)
    {
        super(message, options);
        this.name = 'SurfaceClientError';
    }
}
