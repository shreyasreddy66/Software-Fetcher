#!/usr/bin/env bash

# Get current script directory.
# From: https://www.stackoverflow.com/questions/59895
scriptDir="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null && pwd )"
scriptName="$(basename -- "$0")"

# Default argument values
patchFinderExe="/opt/esri/patchfinder/Patchfinder"
patchFinderExeProvided=false
listProducts=false
listProductsProvided=false
listPatches=false
listPatchesProvided=false
oatsUser=`whoami`
oatsUserProvided=false
currentUser=`whoami`


# Print usage
usage() {
  cat << EOF

  This script provides a wrapper to the PatchFinder utility so as to
  simplify the process of obtaining a list of ArcGIS products and patches
  that are installed on the current machine.

  You must specify at least one of the -c and -p options to indicate whether
  you want the tool to return a list of core ArcGIS products or ArcGIS
  patches (or both).

  NOTE: The PatchFinder utility will only detect tools that are installed
  for the user for which it is running.  By default, this script will attempt
  to find a user named "oats*" and will run as that user.


  Usage:
    $scriptName [-c] [-f path_to_patchfinder] [-h] [-p] [-u username]

  Options:
    -c
      List the core ArcGIS products that are installed on this machine.
      Default is: $listProducts

    -f path_to_patchfinder
      Use the specified file as the PatchFinder executable.
      Default is: $patchFinderExe

    -h
      Prints this message and exits.

    -p
      List the ArcGIS patches that are installed on this machine.
      Default is: $listPatches

    -u username
      The name of the user as which this script should attempt to run.  The
      user running the script must be in the list of allowable sudoers.
      Default is: $oatsUser

  Examples:
    $scriptName -c

    $scriptName -p -u user1234
EOF
}


# Okay, so I'm not sure how maintainable this will be long-term, and in any
# case this is going to take some 'splainin, if only for my future self.  So
# here goes...
#
# As of this writing (30 Apr 2020 and ArcGIS 10.8), PatchFinder for Linux
# is a menu-driven command-line tool; as far as I can tell, there is no way
# to pass in command-line arguments to get the specific information that you
# want.  It expects you to choose specific software products interactively,
# read the results in person, etc.  <Editorial comments deleted>
#
# When you first run the script, you're prompted with a screen that looks
# something like this (excuse the leading "#" characters):
#
#
# -----------------------------------------------------------------------------
#   ###################################################################
#   ===================================================================
#               Welcome to the ESRI Patch Finder utility
#   ===================================================================
#   ###################################################################
#
#   ...
#
#   Select a Product to Search
#   ===================================================================
#   (1) ArcGIS Server
#
#   Please make a selection from the list above or [q] to quit (1):
# -----------------------------------------------------------------------------
#
#
# ...or if you run PatchFinder on a machine with multiple ArcGIS products
# installed, the last part of the screen will look something like this:
#
#
# -----------------------------------------------------------------------------
#   ...
#
#   Select a Product to Search
#   ===================================================================
#   (1) ArcGIS GeoEvent
#   (2) ArcGIS Server
#   (3) All
#
#   Please make a selection from the list above or [q] to quit (3):
# -----------------------------------------------------------------------------
#
#
# When you dive into one of these options to get more information, you get
# a printout that looks something like this:
#
#
# -----------------------------------------------------------------------------
#   Searching ArcGIS GeoEvent ...
#
#   *********ArcGIS GeoEvent Extension install summary:********
#   ArcGIS GeoEvent Server 10.8 Install Location:
#   /opt/esri/arcgis/server/GeoEvent
#
#   Service Pack / Patch / Hot Fix Found:
#
#   Patch-ID: ArcGIS GeoEvent Server 10.8 Patch 1
#   Date Installed: 04/10/20 18:13:09
#
#   *******************************************************************
# -----------------------------------------------------------------------------
#
#
# ...so that's what we're working with in the remainder of this script.


get_last_menu_number() {
  # This is a helpful function that will find the highest-numbered item in
  # the PatchFinder menu.
  #
  # Example #1: consider a list like:
  #   (1) ArcGIS Server
  # In this case, the function will return "1".
  #
  # Example #2: consider a list like:
  #   (1) ArcGIS GeoEvent
  #   (2) ArcGIS Server
  #   (3) All
  # In this case, the function will return "3".

  # Deciphering this command:
  #  1) If we're not already running as the correct user, run PatchFinder in
  #     a subshell as the specified user.  (That's the outer "if..else".)
  #  2) Within the command that we're running, use command continuation
  #     (those trailing backslashes) to clarify where we're piping the
  #     output.
  #  3) Echo a 'q' into PatchFinder so it just prints its menu and exits
  #  4) Search for the lines that start with a "<whitespace>(<number>)" pattern
  #  5) Retrieve the last one of those matching lines
  #  6) Extract the numeric value from that line
  #  7) Store that number into the "patchFinderMenuOpt" variable
  if [ "$oatsUser" = "$currentUser" ]; then
    patchFinderMenuOpt=$( \
      echo 'q' | ${patchFinderExe} | \
      grep -E '^\s*\([0-9]+\)' | \
      tail -n 1 | \
      grep -o -E '[0-9]+' \
    )
  else
    patchFinderMenuOpt=$( \
      sudo -H -u "$oatsUser" bash -c "echo 'q' | ${patchFinderExe}" | \
      grep -E '^\s*\([0-9]+\)' | \
      tail -n 1 | \
      grep -o -E '[0-9]+' \
    )
  fi

  return $patchFinderMenuOpt
}


print_all_installed_patches() {
  # This function prints all of the ArcGIS patches that are installed on this
  # machine.

  get_last_menu_number
  patchFinderMenuOpt=$?

  # Run PatchFinder a second time and pass in the menu option that we just
  # extracted, and then a 'q' to exit.  Decipering this command:
  #  1) If we're not already running as the correct user, run PatchFinder in
  #     a subshell as the specified user.  (That's the outer "if..else".)
  #  2) Within the command that we pass to the subshell, use command
  #     continuation (those trailing backslashes) to clarify where we're
  #     piping the output.
  #  3) Send a HereDoc as input to PatchFinder
  #    a) The HereDoc contains the menu option that we identified above,
  #       followed by a 'q' to exit PatchFinder
  #    b) The HereDoc contents start on the first new line -- so, first non-
  #       continued line -- after the "EOH" identifier.
  #  4) Take the output from PatchFinder and search for lines that contain
  #     the "Patch-ID" string.  For example:
  #       Patch-ID: ArcGIS GeoEvent Server 10.8 Patch 1
  #  5) Strip off the leading part of this string so that only the patch name
  #     is printed.
  if [ "$oatsUser" = "$currentUser" ]; then
    ${patchFinderExe} << EOH | \
      grep 'Patch-ID' | \
      sed -e 's/\s*Patch-ID:\s*//'
${patchFinderMenuOpt}
q
EOH
  else
    sudo -H -u "$oatsUser" bash -c "${patchFinderExe} << EOH | \
      grep 'Patch-ID' | \
      sed -e 's/\s*Patch-ID:\s*//'
${patchFinderMenuOpt}
q
EOH
"
  fi
}


print_all_installed_products() {
  # This function prints all of the ArcGIS products that are installed on
  # this machine.

  get_last_menu_number
  patchFinderMenuOpt=$?

  # Run PatchFinder a second time and pass in the menu option that we just
  # extracted, and then a 'q' to exit.  Decipering this command:
  #  1) If we're not already running as the correct user, run PatchFinder in
  #     a subshell as the specified user.  (That's the outer "if..else".)
  #  2) Within the command that we're running, use command continuation
  #     (those trailing backslashes) to clarify where we're piping the
  #     output.
  #  3) Send a HereDoc as input to PatchFinder
  #    a) The HereDoc contains the menu option that we identified above,
  #       followed by a 'q' to exit PatchFinder
  #    b) The HereDoc contents start on the first new line -- so, first non-
  #       continued line -- after the "EOH" identifier.
  #  4) Take the output from PatchFinder and search for lines that end with
  #    "Install Location:".  For example:
  #       ArcGIS GeoEvent Server 10.8 Install Location:
  #  5) Strip off the trailing part of this string so that only the product
  #     name is printed.
  if [ "$oatsUser" = "$currentUser" ]; then
    ${patchFinderExe} << EOH | \
      grep -E ' Install Location:\s*$' | \
      sed -e 's/\s*Install Location:\s*$//' | \
      sed -e 's/^\s*//'
${patchFinderMenuOpt}
q
EOH
  else
    sudo -H -u "$oatsUser" bash -c "${patchFinderExe} << EOH | \
      grep -E ' Install Location:\s*$' | \
      sed -e 's/\s*Install Location:\s*$//' | \
      sed -e 's/^\s*//'
${patchFinderMenuOpt}
q
EOH
"
  fi
}


# Process arguments
while [ -n "$1" ]; do
  case "$1" in
  -c)
    listProductsProvided=true
    ;;
  -f)
    patchFinderExe="$2"
    patchFinderExeProvided=true
    shift
    ;;
  -h)
      usage
      exit 0
      ;;
  -p)
    listPatchesProvided=true
    ;;
  -u)
    oatsUser="$2"
    oatsUserProvided=true
    shift
    ;;
  *)
    echo "Unknown parameter: $1"
    exit 1
    ;;
  esac
  shift
done

# Error checking
if [ ! -f "$patchFinderExe" ]; then
  echo "'$patchFinderExe' not found"
  exit 1
fi

# If no user name was provided, determine the OATS user account that we're
# supposed to use to run PatchFinder.  (PatchFinder must be run as the user
# that owns the ArcGIS installation.)
if [ "$oatsUserProvided" != true ]; then
  oatsUserCount=$(cat /etc/passwd | grep -e "^oats" | wc -l)
  if [ "$oatsUserCount" -lt "1" ]; then
    echo "No 'oats' users found"
    exit 1
  elif [ "$oatsUserCount" -gt "1" ]; then
    echo "Multiple 'oats' users found; please specify one with -u"
    exit 1
  else
    tempUser=$(cat /etc/passwd | grep oats | grep -o -e "^[^:]*")
    if [ ! -z "$tempUser" ]; then
      oatsUser="$tempUser"
    fi
  fi
fi

# Print whichever items have been requested
if [ "$listProductsProvided" = true ]; then
  print_all_installed_products
fi
if [ "$listPatchesProvided" = true ]; then
  print_all_installed_patches
fi
